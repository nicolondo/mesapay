import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { loadChartOfAccounts } from "@/lib/erp/ledger";
import { chartDoc } from "@/lib/erp/accountingExportDocs";
import { chartTypeKey, filterChartTree } from "@/lib/erp/chartLabels";
import { CHART_SORT_COLUMNS, sortChartHierarchy } from "@/lib/erp/chartHierarchySort";
import { csvRemovedResponse, exportResponse, readExportFormat } from "@/lib/export/respond";
import { sortFromSearchParams } from "@/lib/tableSort";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Plan de cuentas completo (activas e inactivas) en Excel o PDF
 * (`format=xlsx|pdf`), con la búsqueda (`q`, conserva las madres) y el orden
 * (`sort`/`dir`) de la pantalla. Las columnas van en el orden que lee la
 * importación: lo copiado del Excel se puede volver a pegar en «Importar
 * plan de cuentas». Sin `format` o con `format=csv` (enlaces viejos) → 410.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const sp = new URL(req.url).searchParams;
  const format = readExportFormat(sp);
  if (format === null || format === "csv") return csvRemovedResponse();
  const q = (sp.get("q") ?? "").trim().slice(0, 80);
  const sort = sortFromSearchParams(CHART_SORT_COLUMNS, null, sp);
  const [chart, t, tx, locale] = await Promise.all([
    loadChartOfAccounts(ctx.restaurantId, { includeInactive: true }),
    getTranslations("opErp"),
    getTranslations("accountingExport"),
    getLocale(),
  ]);
  const tr = t as unknown as (key: string, values?: Record<string, string | number>) => string;
  const typeLabel = (type: string) => t(chartTypeKey(type));
  const rows = sortChartHierarchy(filterChartTree(chart, q), sort, { locale, typeLabel });
  const colLabel = { code: "chartCodeLabel", name: "chartNameLabel", type: "chartColType" } as const;
  const doc = chartDoc(rows, {
    t: tr,
    yes: tx("yes"),
    no: tx("no"),
    typeLabel,
    filters: [
      ...(q ? [{ label: tx("search"), value: q }] : []),
      ...(sort
        ? [{ label: t("tableSortMobileLabel"), value: `${t(colLabel[sort.column])} (${t(sort.dir === "desc" ? "sortDirDesc" : "sortDirAsc")})` }]
        : []),
    ],
  });
  return exportResponse(doc, format, ctx);
}

export const GET = secureApi(GETHandler);
