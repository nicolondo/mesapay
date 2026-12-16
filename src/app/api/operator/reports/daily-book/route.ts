import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { dailyBookDoc } from "@/lib/erp/reports/exportDocs";
import { reportPeriodText } from "@/lib/erp/reports/exportPeriod";
import { csvRemovedResponse, exportResponse, tooManyRows } from "@/lib/export/respond";
import { buildDailyBook, parseDailyBookMode } from "@/lib/erp/reports/dailyBook";
import { makeSourceLabel } from "@/lib/erp/reports/labels";
import { dailyBookQuery, periodFromQuery, searchParamsToObject } from "@/lib/erp/reports/params";
import { currentMonthPeriod, periodToUtcRange, todayIso } from "@/lib/erp/reports/period";
import { loadEntriesWithLines } from "@/lib/erp/reports/queries";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Libro diario: `?desde&hasta&modo=detallado|resumido[&format=xlsx|pdf]`. Sin
 * fechas, el MES en curso (el paso natural del diario). JSON
 * `{ period, mode, entries | days, stats }` o el archivo (Excel o PDF):
 * detallado, las líneas de cada comprobante con su subtotal; resumido, los
 * totales por día y cuenta. `format=csv` → 410 (retirado).
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = dailyBookQuery.safeParse(
    searchParamsToObject(new URL(req.url).searchParams),
  );
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const q = parsed.data;
  // Enlaces viejos al CSV: 410 antes de consultar nada.
  if (q.format === "csv") return csvRemovedResponse();
  const today = todayIso();
  const period = periodFromQuery(
    q.desde || q.hasta || q.anio ? q : currentMonthPeriod(today),
    today,
  );
  if (!period) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const mode = parseDailyBookMode(q.modo);
  const { from, to } = periodToUtcRange(period);
  if (q.format && mode === "detallado") {
    // Detallado = una fila por línea (más subtotales): con más líneas que el
    // límite no cabe; se cuenta antes de cargar el rango.
    const lines = await db.journalLine.count({ where: { entry: { restaurantId: ctx.restaurantId, date: { gte: from, lt: to } } } });
    const tooLarge = tooManyRows(lines, q.format);
    if (tooLarge) return tooLarge;
  }
  const entries = await loadEntriesWithLines(ctx.restaurantId, from, to);
  const book = buildDailyBook(entries, { mode });

  if (q.format) {
    const [t, tErp, tx, locale] = await Promise.all([
      getTranslations("opReportes"),
      getTranslations("opErp"),
      getTranslations("accountingExport"),
      getLocale(),
    ]);
    const doc = dailyBookDoc(book, {
      t,
      period: reportPeriodText(t, locale as Locale, period),
      desde: period.desde,
      hasta: period.hasta,
      filters: [{ label: t("dbMode"), value: mode === "resumido" ? t("dbSummarized") : t("dbDetailed") }],
      sourceLabel: makeSourceLabel(tErp),
      totalLabel: tx("total"),
    });
    return exportResponse(doc, q.format, ctx);
  }

  return NextResponse.json({
    period: { desde: period.desde, hasta: period.hasta },
    ...book,
  });
}

export const GET = secureApi(GETHandler);
