import { readCents } from "@/lib/erp/ledgerCents";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { sortExpenseRows, EXPENSE_SORT_COLUMNS } from "@/lib/erp/expenseSort";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import {
  accountingMonthRange,
  computeMonthPnl,
  loadPurchasesBook,
  loadSalesBook,
} from "@/lib/erp/accountingData";
import { reportingPaymentMethod } from "@/lib/payments/methods";
import { expenseBaseCents, expensePayableCents, isExpenseDocumentType } from "@/lib/erp/expenseTax";
import { bogotaTodayIso } from "@/lib/bogota";
import { displayDay } from "@/lib/dates/exportDay";
import {
  dropStaleLineMatches,
  expenseListWhere,
  hasExpenseFilters,
  matchesStatus,
  parseExpenseListParams,
} from "@/lib/erp/expenseList";
import { ensureExpenseNumbers, formatExpenseNumber } from "@/lib/erp/expenseNumber";
import { EXPENSE_LINES_INCLUDE, effectiveExpenseLines } from "@/lib/erp/expenseLines";
import { expenseAccountFor } from "@/lib/erp/posting";
import { resolvePostableCode } from "@/lib/erp/chart";
import { loadAccountIndex } from "@/lib/erp/ledger";
import {
  expensesDoc,
  pnlDoc,
  purchasesBookDoc,
  salesBookDoc,
  type ExpenseExportRow,
} from "@/lib/erp/accountingExportDocs";
import { PNL_CATEGORY_SORT_COLUMNS, sortPnlCategoryRows } from "@/lib/erp/accountingClientSort";
import { payMethodLabel } from "@/lib/erp/payMethodLabels";
import { EXPORT_MAX_ROWS, csvRemovedResponse, exportResponse, readExportFormat, tooManyRows } from "@/lib/export/respond";
import { sortFromSearchParams } from "@/lib/tableSort";
import { defaultLocale, isLocale } from "@/i18n/config";
import { dayText, monthText, sortFilter } from "@/lib/export/headerText";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];
const BOOKS = ["sales", "purchases", "expenses", "pnl"] as const;

/**
 * Día que muestra Libros/Gastos para cada fecha (cobro, recepción, pago,
 * vencimiento, fecha del gasto): `displayDay`, la regla de `exportDay.ts`.
 * Para los valores que el sistema escribe en esos campos (mediodía de
 * Bogotá o instantes) es el día de Bogotá, el mismo de `formatDate`.
 */
const day = (d: Date | null): string | null => (d ? displayDay(d) : null);

/**
 * Exportación (Excel o PDF) de los libros de la pestaña Contabilidad:
 * `?book=sales|purchases|pnl&month=YYYY-MM&format=xlsx|pdf` y
 * `?book=expenses&<filtros de la lista>&format=xlsx|pdf`.
 *
 *  · ventas: cuentas cobradas del mes de NEGOCIO y, al final, las notas
 *    crédito aceptadas como documentos en NEGATIVO (con la factura que
 *    ajustan); total;
 *  · compras: OCs recibidas del mes con impuestos, retenciones y total;
 *  · gastos: la lista FILTRADA y ORDENADA tal como se ve (período,
 *    búsqueda, proveedor, concepto, cuenta, estado, `sort`/`dir`); el mes
 *    solo, sin filtros, lleva además las compras que no van al inventario;
 *  · PYG: el estado de pérdidas y ganancias del mes y las ventas por
 *    categoría (con su orden: `sort`/`dir` de la tabla).
 *
 * Sin `format` o con `format=csv` (enlaces viejos) → 410 explícito.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const { searchParams } = new URL(req.url);
  const format = readExportFormat(searchParams);
  if (format === null || format === "csv") return csvRemovedResponse();
  const book = searchParams.get("book") as (typeof BOOKS)[number] | null;
  const month = searchParams.get("month") ?? "";
  const expenseFilters = book === "expenses" ? parseExpenseListParams(searchParams) : null;
  // Mes de NEGOCIO del comercio para ventas, compras y PYG (como el libro);
  // los gastos viven en una FECHA y van por el mes calendario.
  const range = await accountingMonthRange(ctx.restaurantId, month);
  if (!book || !BOOKS.includes(book) || (book === "expenses" ? !expenseFilters : !range)) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const [t, tx, localeValue] = await Promise.all([
    getTranslations("opErp"),
    getTranslations("accountingExport"),
    getLocale(),
  ]);
  const locale = isLocale(localeValue) ? localeValue : defaultLocale;
  const tr = t as unknown as (key: string, values?: Record<string, string | number>) => string;
  const totalLabel = tx("total");

  if (book === "sales") {
    const { orders, creditNotes } = await loadSalesBook(ctx.restaurantId, range!);
    const doc = salesBookDoc(
      [
        ...orders.map((o) => ({
          date: day(o.paidAt),
          code: o.shortCode,
          table: o.table ? (o.table.label ?? String(o.table.number)) : "",
          subtotalCents: o.subtotalCents,
          tipCents: o.tipCents,
          taxCents: o.taxCents,
          totalCents: o.totalCents,
          // El efectivo histórico (demo_cash) sale como efectivo, como el de hoy.
          methods: [...new Set(o.payments.map((p) => payMethodLabel(reportingPaymentMethod(p.method), tr)))].join(", "),
          invoice: o.simpleInvoice ? String(o.simpleInvoice.invoiceNumber) : "",
        })),
        // Notas crédito: el subtotal lleva el impuesto embebido → total en negativo.
        ...creditNotes.map((n) => ({
          date: n.date,
          code: n.documentNumber,
          table: t("csvCreditNote"),
          subtotalCents: -n.totalCents,
          tipCents: 0,
          taxCents: 0,
          totalCents: -n.totalCents,
          methods: "",
          invoice: n.invoiceNumber,
          creditNote: true,
        })),
      ],
      { t: tr, month, period: monthText(month, locale), totalLabel },
    );
    return exportResponse(doc, format, ctx);
  }

  if (book === "purchases") {
    const { rows } = await loadPurchasesBook(ctx.restaurantId, range!);
    const doc = purchasesBookDoc(
      rows.map((r) => ({
        date: day(r.receivedAt),
        po: `OC-${String(r.number).padStart(4, "0")}`,
        supplier: r.supplierName,
        supplierInvoice: r.supplierInvoiceNumber ?? "",
        netCents: r.receivedCents,
        ivaCents: r.ivaCents,
        incCents: r.incCents,
        retefuenteCents: r.retefuenteCents,
        reteIvaCents: r.reteIvaCents,
        reteIcaCents: r.reteIcaCents,
        // Total a pagar = neto + IVA + INC − retenciones.
        totalCents: r.receivedCents + r.ivaCents + r.incCents - r.retefuenteCents - r.reteIvaCents - r.reteIcaCents,
        dueDate: day(r.invoiceDueAt),
        paidDate: day(r.paidAt),
      })),
      { t: tr, month, period: monthText(month, locale), totalLabel },
    );
    return exportResponse(doc, format, ctx);
  }

  if (book === "pnl") {
    const pnl = await computeMonthPnl(ctx.restaurantId, range!);
    const sort = sortFromSearchParams(PNL_CATEGORY_SORT_COLUMNS, null, searchParams);
    const categories = sortPnlCategoryRows(pnl.categoryBreakdown, sort, { locale });
    const colLabel = { category: "catColCategory", sales: "catColSales", cmv: "catColCmv", margin: "catColMargin" } as const;
    const doc = pnlDoc(pnl, categories, {
      t: tr,
      month,
      period: monthText(month, locale),
      totalLabel,
      filters: sortFilter(sort, (c) => t(colLabel[c]), tr),
    });
    return exportResponse(doc, format, ctx);
  }

  // ── Gastos ──
  const filters = expenseFilters!;
  const wholeMonth = filters.period.kind === "month" && !hasExpenseFilters(filters);
  await ensureExpenseNumbers(ctx.restaurantId);
  const today = bogotaTodayIso();
  // La lista pagina; el archivo lleva todo lo filtrado, acotado en la base al
  // límite del formato (+1 para saber que se pasó → 413 sin cargar el resto).
  const fetched = await readCents(db.expense.findMany({
    where: await expenseListWhere(ctx.restaurantId, filters),
    orderBy: [{ date: "asc" }, { number: "asc" }],
    include: { supplier: { select: { name: true, taxId: true } }, costCenter: { select: { id: true, name: true } }, lines: EXPENSE_LINES_INCLUDE },
    take: EXPORT_MAX_ROWS[format] + 1,
  }));
  const tooLarge = tooManyRows(fetched.length, format);
  if (tooLarge) return tooLarge;
  // Igual que la lista: un gasto con ítems desfasados no sale por ellos.
  const current = await dropStaleLineMatches(ctx.restaurantId, filters, fetched);
  const matching = current.filter((e) => matchesStatus(e, filters.status, today));
  // Con un orden elegido en la lista (`sort`/`dir`), el archivo sale igual
  // que la pantalla; sin él, el libro de siempre (fecha y número).
  const expenses = filters.sort
    ? sortExpenseRows(
        matching.map((e) => ({ ...e, supplierName: e.supplier?.name ?? null })),
        filters.sort,
        today,
        { locale },
      )
    : matching;
  const purchases = wholeMonth && range
    ? await loadPurchasesBook(ctx.restaurantId, range)
    : { rows: [] as Awaited<ReturnType<typeof loadPurchasesBook>>["rows"] };
  const docLabel = (type: string, number: string | null) => {
    const kind = isExpenseDocumentType(type) && type !== "none" ? t(`expenseDocType_${type}`) : "";
    return [kind, number ?? ""].filter(Boolean).join(" ");
  };
  // Ítems con la cuenta que usa el motor (la fijada o la de la categoría,
  // resuelta al auxiliar imputable) y su nombre en el plan del comercio.
  const accountIndex = await loadAccountIndex(ctx.restaurantId);
  const accountNames = new Map(
    (await db.ledgerAccount.findMany({ where: { restaurantId: ctx.restaurantId }, select: { code: true, name: true } })).map((a) => [a.code, a.name]),
  );
  const itemsOf = (e: (typeof expenses)[number]) =>
    effectiveExpenseLines(e).map((l) => {
      // La misma que asienta el motor: la fijada (o la de la categoría),
      // resuelta a su auxiliar imputable.
      const engine = l.accountCode ?? expenseAccountFor(e.category);
      const code = resolvePostableCode(accountIndex, engine) ?? engine;
      return {
        description: l.description ?? "",
        account: [code, accountNames.get(code)].filter(Boolean).join(" · "),
        costCenter: l.costCenter?.name ?? "",
        subtotalCents: l.subtotalCents,
        discountCents: l.discountCents + l.orderDiscountCents,
        baseCents: l.baseCents,
        ivaPct: l.ivaPct,
        ivaCents: l.ivaCents,
        incCents: l.incCents,
        costCents: l.costCents,
      };
    });
  const rows: ExpenseExportRow[] = [
    ...expenses.map((e) => ({
      items: itemsOf(e),
      number: formatExpenseNumber(e.number) ?? "",
      date: day(e.date),
      category: e.category,
      description: e.description ?? "",
      supplier: e.supplier?.name ?? "",
      amountCents: e.amountCents,
      supplierTaxId: e.supplier?.taxId ?? "",
      document: docLabel(e.documentType, e.documentNumber),
      netCents: expenseBaseCents(e),
      ivaCents: e.ivaCents,
      incCents: e.incCents,
      retefuenteCents: e.retefuenteCents,
      reteIvaCents: e.reteIvaCents,
      reteIcaCents: e.reteIcaCents,
      payableCents: expensePayableCents(e),
    })),
  ];
  const nonInventory = purchases.rows
    .filter((p) => p.nonInventoryReceivedCents + p.nonInventoryIncCents + p.nonInventoryNonDeductibleTaxCents > 0)
    .map((p) => ({
      date: day(p.receivedAt),
      supplier: p.supplierName,
      document: [`OC-${String(p.number).padStart(4, "0")}`, p.supplierInvoiceNumber].filter(Boolean).join(" · "),
      amountCents: p.nonInventoryReceivedCents + p.nonInventoryIncCents + p.nonInventoryNonDeductibleTaxCents,
    }));
  const period =
    filters.period.kind === "month"
      ? monthText(filters.period.month, locale)
      : filters.period.kind === "range"
        ? `${dayText(filters.period.desde, locale)} – ${dayText(filters.period.hasta, locale)}`
        : t("expPeriodAllLabel");
  // Filtros tal como los ve el operador (nombres, no ids), sólo de su comercio.
  const [supplier, account] = await Promise.all([
    filters.supplierId && filters.supplierId !== "none"
      ? db.supplier.findFirst({ where: { id: filters.supplierId, restaurantId: ctx.restaurantId }, select: { name: true } })
      : null,
    filters.account
      ? db.ledgerAccount.findFirst({ where: { code: filters.account, restaurantId: ctx.restaurantId }, select: { name: true } })
      : null,
  ]);
  const shownFilters = [
    ...(filters.q ? [{ label: t("expSearchLabel"), value: filters.q }] : []),
    ...(filters.supplierId
      ? [{ label: t("expFilterSupplier"), value: filters.supplierId === "none" ? t("expNoSupplier") : (supplier?.name ?? "—") }]
      : []),
    ...(filters.category ? [{ label: t("expFilterCategory"), value: filters.category }] : []),
    ...(filters.account ? [{ label: t("expFilterAccount"), value: [filters.account, account?.name].filter(Boolean).join(" · ") }] : []),
    ...(filters.status !== "all" ? [{ label: t("expStatusLabel"), value: t(`expStatus_${filters.status}`) }] : []),
    ...sortFilter(filters.sort, (c: (typeof EXPENSE_SORT_COLUMNS)[number]) => t(EXPENSE_COL_KEY[c]), tr),
  ];
  const fileBase =
    filters.period.kind === "month"
      ? `gastos-${filters.period.month}`
      : filters.period.kind === "range"
        ? `gastos-${filters.period.desde}-a-${filters.period.hasta}`
        : "gastos";
  return exportResponse(expensesDoc(rows, { t: tr, fileBase, period, filters: shownFilters, totalLabel, nonInventory }), format, ctx);
}

const EXPENSE_COL_KEY: Record<(typeof EXPENSE_SORT_COLUMNS)[number], string> = {
  number: "expColNumber",
  date: "expColDate",
  supplier: "expColSupplier",
  category: "expColCategory",
  total: "expColTotal",
  status: "expColStatus",
};

export const GET = secureApi(GETHandler);
