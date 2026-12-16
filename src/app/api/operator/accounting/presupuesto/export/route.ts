import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { defaultLocale, isLocale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { loadBudgetExecution } from "@/lib/erp/budgets";
import { BUDGET_SORT_COLUMNS, sortBudgetRows, type BudgetSortColumn } from "@/lib/erp/accountingClientSort";
import { budgetDoc } from "@/lib/erp/accountingExportDocs";
import { monthText, sortFilter } from "@/lib/export/headerText";
import { csvRemovedResponse, exportResponse, readExportFormat } from "@/lib/export/respond";
import { sortFromSearchParams } from "@/lib/tableSort";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

const COL_LABEL: Record<BudgetSortColumn, string> = {
  account: "budgetColAccount",
  center: "budgetColCenter",
  budget: "budgetColBudget",
  actual: "budgetColActual",
  variance: "budgetColVariance",
  pct: "budgetColPct",
};

/**
 * Ejecución del presupuesto de un mes (`month=YYYY-MM`): presupuesto vs.
 * real por cuenta y centro con su semáforo, en Excel o PDF y con el orden
 * de la pantalla. Mes inválido → 400; sin `format` o `format=csv` → 410.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const sp = new URL(req.url).searchParams;
  const format = readExportFormat(sp);
  if (format === null || format === "csv") return csvRemovedResponse();
  const ym = /^(\d{4})-(\d{2})$/.exec(sp.get("month") ?? "");
  const year = ym ? Number(ym[1]) : NaN;
  const month = ym ? Number(ym[2]) : NaN;
  if (!ym || year < 2020 || year > 2100 || month < 1 || month > 12) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const monthKey = `${ym[1]}-${ym[2]}`;
  const sort = sortFromSearchParams(BUDGET_SORT_COLUMNS, null, sp);
  const [execution, t, tx, localeValue] = await Promise.all([
    loadBudgetExecution(ctx.restaurantId, year, month),
    getTranslations("opErp"),
    getTranslations("accountingExport"),
    getLocale(),
  ]);
  const locale = isLocale(localeValue) ? localeValue : defaultLocale;
  const tr = t as unknown as (key: string, values?: Record<string, string | number>) => string;
  const doc = budgetDoc(sortBudgetRows(execution.rows, sort, { locale }), {
    t: tr,
    month: monthKey,
    period: monthText(monthKey, locale),
    totalLabel: tx("total"),
    filters: sortFilter(sort, (c) => tr(COL_LABEL[c]), tr),
  });
  return exportResponse(doc, format, ctx);
}

export const GET = secureApi(GETHandler);
