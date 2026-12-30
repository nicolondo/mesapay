import { secureApi } from "@/lib/secureApi";
import { z } from "zod";
import { practicedExport } from "@/lib/erp/reports/practicedExport";
import { practicedKinds } from "@/lib/erp/reports/practicedRetentions";
import { practicedColumns } from "@/lib/erp/reports/practicedView";
import { parseSortParams } from "@/lib/tableSort";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { taxesDetailDoc } from "@/lib/erp/reports/exportDocs";
import { reportPeriodText } from "@/lib/erp/reports/exportPeriod";
import { csvRemovedResponse, exportResponse } from "@/lib/export/respond";
import { makeSourceLabel } from "@/lib/erp/reports/labels";
import { baseReportQuery, periodFromQuery, searchParamsToObject } from "@/lib/erp/reports/params";
import { currentMonthPeriod, todayIso } from "@/lib/erp/reports/period";
import { taxesDetailCsvRows } from "@/lib/erp/reports/taxesDetail";
import { loadTaxesDetailReport } from "@/lib/erp/reports/taxesReport";
import { businessDayStartLabel } from "@/lib/erp/reports/taxesPeriod";
import { loadTaxCutoffHour } from "@/lib/erp/reports/taxesQueries";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const query = baseReportQuery.extend({
  retencion: z.enum([...practicedKinds, "todas"]).optional(),
  search: z.string().trim().max(150).optional(),
  sort: z.string().optional(),
  dir: z.string().optional(),
});

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Impuestos detallados: `?desde&hasta[&format=xlsx|pdf]` (sin fechas: el mes
 * en curso). JSON `{ period, sales, purchases, practicadas, aFavor, stats }`
 * (una fila por documento y tarifa —las notas crédito aceptadas, en
 * negativo y con la factura que ajustan—; retenciones por documento y concepto) o el
 * archivo (Excel o PDF): una sección por bloque (ventas, compras, gastos,
 * retenciones) con Fecha, Documento, NIT, Tercero, Impuesto/Concepto,
 * Tarifa, Base, Valor y su total. `format=csv` → 410 (retirado).
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = query.safeParse(searchParamsToObject(new URL(req.url).searchParams));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const q = parsed.data;
  // Enlaces viejos al CSV: 410 antes de consultar nada.
  if (q.format === "csv") return csvRemovedResponse();
  const today = todayIso();
  const period = periodFromQuery(q.desde || q.hasta || q.anio ? q : currentMonthPeriod(today), today);
  if (!period) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const detail = await loadTaxesDetailReport(ctx.restaurantId, period, !!q.retencion);
  const kinds = q.retencion && q.retencion !== "todas" ? [q.retencion] : practicedKinds;
  const selected = kinds.map((k) => detail.practiced[k]);
  if (q.retencion && !q.format) return NextResponse.json({ sections: selected });

  if (q.format) {
    const [t, tRep, tErp, tx, tDrill, locale, cutoffHour] = await Promise.all([
      getTranslations("opImpuestosRep"),
      getTranslations("opReportes"),
      getTranslations("opErp"),
      getTranslations("accountingExport"),
      getTranslations("opReportDrill"),
      getLocale(),
      loadTaxCutoffHour(ctx.restaurantId),
    ]);
    // Con hora de corte, la cabecera dice dónde empieza y termina cada día.
    const dayStart = businessDayStartLabel(cutoffHour, locale as Locale);
    const sections = {
      sales: t("secSales"),
      purchases: t("secPurchases"),
      expenses: t("secExpenses"),
      practicadas: t("secRetPracticed"),
      aFavor: t("secRetFavor"),
    };
    const rows = taxesDetailCsvRows({ ...detail, practicadas: [] }, {
      sections,
      taxLabel: (kind) => (kind === "iva" ? t("famIva") : t("famInc")),
      finalConsumer: t("finalConsumer"),
      unnumbered: tRep("unnumbered"),
      voided: tRep("voided"),
      sourceLabel: makeSourceLabel(tErp),
      creditNoteDocument: (document, invoice) => t("csvCreditNoteDocument", { document, invoice }),
    });
    const doc = taxesDetailDoc(rows, {
      t,
      tRep,
      // El bloque de practicadas se sustituye abajo por sus tres secciones.
      sectionTitles: [sections.sales, sections.purchases, sections.expenses, sections.practicadas, sections.aFavor],
      desde: period.desde,
      hasta: period.hasta,
      period: reportPeriodText(tRep, locale as Locale, period),
      filters: dayStart ? [{ label: t("businessDayLabel"), value: t("businessDayValue", { hour: dayStart }) }] : [],
      totalLabel: tx("total"),
      timeHeader: tDrill("colTime"),
    });
    const filter = { sort: parseSortParams(practicedColumns, null, q), search: q.search ?? "" };
    const practiced = selected.map((section) =>
      practicedExport(section, locale as Locale, t, tRep, makeSourceLabel(tErp), filter));
    if (filter.search) doc.filters.push({ label: t("retSearch"), value: filter.search });
    if (q.retencion) {
      doc.fileBase = `retenciones-${q.retencion}-${period.desde}-a-${period.hasta}`;
      doc.title = t("statRetPracticed");
      doc.sections = practiced;
    } else {
      doc.sections.splice(doc.sections.findIndex((s) => s.title === sections.practicadas), 1, ...practiced);
    }
    return exportResponse(doc, q.format, ctx);
  }

  return NextResponse.json({
    period: { desde: period.desde, hasta: period.hasta },
    sales: detail.sales,
    purchases: detail.purchases,
    expenses: detail.expenses,
    practicadas: detail.practicadas,
    otrosMovimientos: selected.flatMap((s) => s.movements),
    pendientes: selected.flatMap((s) => s.pending),
    aFavor: detail.aFavor,
    stats: detail.stats,
  });
}

export const GET = secureApi(GETHandler);
