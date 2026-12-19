import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import {
  buildBalanceSheet,
  openPeriodStart,
} from "@/lib/erp/reports/balanceSheet";
import { balanceSheetDoc } from "@/lib/erp/reports/exportDocs";
import { csvRemovedResponse, exportResponse } from "@/lib/export/respond";
import { balanceSheetQuery, cutoffFromQuery, searchParamsToObject } from "@/lib/erp/reports/params";
import { periodToUtcRange } from "@/lib/erp/reports/period";
import {
  loadBalancesThrough,
  loadClosingDates,
  loadReportAccounts,
} from "@/lib/erp/reports/queries";
import type { ModuleSlug } from "@/lib/modules";
import { fmtIsoDate, fmtIsoDateNumeric } from "@/app/operator/reportes/_components/fmt";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Estado de situación financiera: `?corte=yyyy-mm-dd[&format=xlsx|pdf]`
 * (corte inclusivo; por defecto hoy). JSON `{ cutoff, openYearStart,
 * sections: { activo, pasivo, patrimonio }, totals, balanced }` o el
 * archivo (Excel o PDF) con el árbol completo, subtotales y totales.
 * `format=csv` → 410 (retirado).
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = balanceSheetQuery.safeParse(
    searchParamsToObject(new URL(req.url).searchParams),
  );
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const q = parsed.data;
  // Enlaces viejos al CSV: 410 antes de consultar nada.
  if (q.format === "csv") return csvRemovedResponse();
  const cutoff = cutoffFromQuery(q);
  const { to } = periodToUtcRange({ desde: cutoff, hasta: cutoff });
  const [balances, accounts, closings, t, locale] = await Promise.all([
    loadBalancesThrough(ctx.restaurantId, to),
    loadReportAccounts(ctx.restaurantId),
    loadClosingDates(ctx.restaurantId),
    getTranslations("opReportes"),
    getLocale(),
  ]);
  const loc = locale as Locale;
  const openYearStart = openPeriodStart(closings, cutoff);
  const bs = buildBalanceSheet({
    balances,
    accounts,
    cutoff,
    openYearStart,
    utilidadLabel: t("bsUtilidad", { since: fmtIsoDateNumeric(openYearStart, loc) }),
  });

  if (q.format) {
    const tx = await getTranslations("accountingExport");
    const doc = balanceSheetDoc(bs, {
      t,
      period: tx("cutoffAt", { date: fmtIsoDate(cutoff, loc) }),
      totalLabel: tx("total"),
    });
    return exportResponse(doc, q.format, ctx);
  }

  return NextResponse.json({
    cutoff: bs.cutoff,
    openYearStart: bs.openYearStart,
    sections: bs.sections,
    totals: bs.totals,
    balanced: bs.balanced,
  });
}

export const GET = secureApi(GETHandler);
