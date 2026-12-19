import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { defaultLocale, isLocale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { listDeferredItems } from "@/lib/erp/deferredQuery";
import { DEFERRED_SORT_COLUMNS, sortDeferredRows, type DeferredSortColumn } from "@/lib/erp/accountingClientSort";
import { deferredDoc } from "@/lib/erp/accountingExportDocs";
import { dayText, sortFilter } from "@/lib/export/headerText";
import { bogotaTodayIso } from "@/lib/bogota";
import { csvRemovedResponse, exportResponse, readExportFormat } from "@/lib/export/respond";
import { sortFromSearchParams } from "@/lib/tableSort";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

const COL_LABEL: Record<DeferredSortColumn, string> = {
  name: "colName",
  kind: "colKind",
  total: "colTotal",
  amortized: "colAmortized",
  balance: "colBalance",
  months: "colMonths",
  status: "colStatus",
};

/**
 * Diferidos (gastos pagados por anticipado e ingresos recibidos por
 * anticipado) con su avance al mes en curso, en Excel o PDF y con el orden
 * de la pantalla (tipo y estado se ordenan por su etiqueta visible).
 * Sin `format` o con `format=csv` → 410.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const sp = new URL(req.url).searchParams;
  const format = readExportFormat(sp);
  if (format === null || format === "csv") return csvRemovedResponse();
  const sort = sortFromSearchParams(DEFERRED_SORT_COLUMNS, null, sp);
  const [items, t, tErp, tx, localeValue] = await Promise.all([
    listDeferredItems(ctx.restaurantId),
    getTranslations("opDiferidos"),
    getTranslations("opErp"),
    getTranslations("accountingExport"),
    getLocale(),
  ]);
  const locale = isLocale(localeValue) ? localeValue : defaultLocale;
  const tr = t as unknown as (key: string, values?: Record<string, string | number>) => string;
  const sorted = sortDeferredRows(items, sort, {
    locale,
    kindLabel: (k) => (k === "expense" ? t("kindExpense") : t("kindIncome")),
    statusLabel: (s) => (s === "closed" ? t("statusClosed") : t("statusActive")),
  });
  const doc = deferredDoc(sorted, {
    t: tr,
    period: tx("cutoffAt", { date: dayText(bogotaTodayIso(), locale) }),
    totalLabel: tx("total"),
    filters: sortFilter(sort, (c) => tr(COL_LABEL[c]), tErp as unknown as (k: string) => string),
  });
  return exportResponse(doc, format, ctx);
}

export const GET = secureApi(GETHandler);
