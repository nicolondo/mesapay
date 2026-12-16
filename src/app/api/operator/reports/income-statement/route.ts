import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { buildIncomeStatement } from "@/lib/erp/reports/incomeStatement";
import { incomeStatementDoc } from "@/lib/erp/reports/exportDocs";
import { reportPeriodText } from "@/lib/erp/reports/exportPeriod";
import { csvRemovedResponse, exportResponse } from "@/lib/export/respond";
import { incomeStatementQuery, periodFromQuery, searchParamsToObject } from "@/lib/erp/reports/params";
import { periodToUtcRange } from "@/lib/erp/reports/period";
import { loadReportAccounts, loadResultMovements } from "@/lib/erp/reports/queries";
import { labelText, type StatementLabel } from "@/lib/erp/reports/statementLabel";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Estado de resultado: `?anio=&desde=&hasta=[&format=xlsx|pdf]` (prioridad de
 * `resolveReportPeriod`: fechas explícitas → ejercicio → 1 de enero → hoy).
 * JSON `{ period, country, classification, cascade, summary, months,
 * issues, hasMovements }` con las etiquetas ya traducidas, o el archivo
 * (Excel o PDF) con bandas, líneas, subtotales, total y resumen mensual.
 * `format=csv` → 410 (retirado).
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = incomeStatementQuery.safeParse(
    searchParamsToObject(new URL(req.url).searchParams),
  );
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const q = parsed.data;
  // Enlaces viejos al CSV: 410 antes de consultar nada.
  if (q.format === "csv") return csvRemovedResponse();
  const period = periodFromQuery(q);
  if (!period) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const { from, to } = periodToUtcRange(period);
  const [movements, accounts, t] = await Promise.all([
    loadResultMovements(ctx.restaurantId, from, to),
    loadReportAccounts(ctx.restaurantId),
    getTranslations("opReportes"),
  ]);
  const stmt = buildIncomeStatement({
    movements,
    accounts,
    country: ctx.country,
    from: period.desde,
    to: period.hasta,
  });
  const label = (l: StatementLabel) => labelText(l, t);

  if (q.format) {
    const [locale, tx] = await Promise.all([getLocale(), getTranslations("accountingExport")]);
    const doc = incomeStatementDoc(stmt, {
      t,
      label,
      period: reportPeriodText(t, locale as Locale, period),
      totalLabel: tx("total"),
    });
    return exportResponse(doc, q.format, ctx);
  }

  return NextResponse.json({
    period: { desde: period.desde, hasta: period.hasta, year: period.year },
    country: stmt.country,
    classification: stmt.classification,
    cascade: stmt.cascade.map((r) => ({ ...r, label: label(r.label) })),
    summary: stmt.summary,
    months: stmt.months,
    issues: stmt.issues.map(label),
    hasMovements: stmt.hasMovements,
  });
}

export const GET = secureApi(GETHandler);
