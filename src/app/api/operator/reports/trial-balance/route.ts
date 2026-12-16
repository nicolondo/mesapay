import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { trialBalanceDoc } from "@/lib/erp/reports/exportDocs";
import { reportPeriodText } from "@/lib/erp/reports/exportPeriod";
import { csvRemovedResponse, exportResponse } from "@/lib/export/respond";
import { periodFromQuery, searchParamsToObject, trialBalanceQuery } from "@/lib/erp/reports/params";
import { periodToUtcRange } from "@/lib/erp/reports/period";
import { loadReportAccounts, loadTrialBalanceRows } from "@/lib/erp/reports/queries";
import {
  buildTrialBalance,
  parseTrialBalanceLevel,
} from "@/lib/erp/reports/trialBalance";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Balance de prueba: `?desde&hasta&nivel=1|2|4|6&cta1&cta2[&format=xlsx|pdf]`.
 * JSON `{ period, level, rows, totals, balanced, differenceCents, filtered }`
 * o el archivo (Excel o PDF) con la jerarquía completa, los filtros y la
 * fila de total. `format=csv` → 410 (retirado).
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = trialBalanceQuery.safeParse(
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
  const [rows, accounts] = await Promise.all([
    loadTrialBalanceRows(ctx.restaurantId, from, to),
    loadReportAccounts(ctx.restaurantId),
  ]);
  const tb = buildTrialBalance(rows, {
    level: parseTrialBalanceLevel(q.nivel),
    accountFrom: q.cta1,
    accountTo: q.cta2,
    accounts,
  });

  if (q.format) {
    const [t, tx, locale] = await Promise.all([
      getTranslations("opReportes"),
      getTranslations("accountingExport"),
      getLocale(),
    ]);
    const levelKey = { 1: "tbLevel1", 2: "tbLevel2", 4: "tbLevel4", 6: "tbLevel6" }[tb.level];
    const filters = [{ label: t("tbLevel"), value: t(levelKey) }];
    if (q.cta1) filters.push({ label: t("tbAccountFrom"), value: q.cta1 });
    if (q.cta2) filters.push({ label: t("tbAccountTo"), value: q.cta2 });
    const doc = trialBalanceDoc(tb, {
      t,
      period: reportPeriodText(t, locale as Locale, period),
      desde: period.desde,
      hasta: period.hasta,
      filters,
      totalLabel: tx("total"),
    });
    return exportResponse(doc, q.format, ctx);
  }

  return NextResponse.json({
    period: { desde: period.desde, hasta: period.hasta },
    level: tb.level,
    rows: tb.rows,
    totals: tb.totals,
    balanced: tb.balanced,
    differenceCents: tb.differenceCents,
    filtered: tb.filtered,
  });
}

export const GET = secureApi(GETHandler);
