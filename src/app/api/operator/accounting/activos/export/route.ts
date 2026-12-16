import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { defaultLocale, isLocale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { listAssets } from "@/lib/erp/activosQuery";
import { ASSET_SORT_COLUMNS, sortAssetRows, type AssetSortColumn } from "@/lib/erp/accountingClientSort";
import { assetsDoc } from "@/lib/erp/accountingExportDocs";
import { dayText, sortFilter } from "@/lib/export/headerText";
import { bogotaTodayIso } from "@/lib/bogota";
import { csvRemovedResponse, exportResponse, readExportFormat } from "@/lib/export/respond";
import { sortFromSearchParams } from "@/lib/tableSort";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

const COL_LABEL: Record<AssetSortColumn, string> = {
  code: "assetColCode",
  name: "assetColName",
  purchase: "assetColPurchase",
  depreciated: "assetColDepreciated",
  book: "assetColBook",
  life: "assetColLife",
  status: "assetColStatus",
};

/**
 * Activos fijos (todos, como la pestaña) con depreciado y valor en libros
 * al día, en Excel o PDF (`format=xlsx|pdf`) y con el orden de la pantalla
 * (`sort`/`dir`). Sin `format` o con `format=csv` → 410.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const sp = new URL(req.url).searchParams;
  const format = readExportFormat(sp);
  if (format === null || format === "csv") return csvRemovedResponse();
  const sort = sortFromSearchParams(ASSET_SORT_COLUMNS, null, sp);
  const [assets, t, tx, localeValue] = await Promise.all([
    listAssets(ctx.restaurantId),
    getTranslations("opErp"),
    getTranslations("accountingExport"),
    getLocale(),
  ]);
  const locale = isLocale(localeValue) ? localeValue : defaultLocale;
  const tr = t as unknown as (key: string, values?: Record<string, string | number>) => string;
  const doc = assetsDoc(sortAssetRows(assets, sort, { locale }), {
    t: tr,
    period: tx("cutoffAt", { date: dayText(bogotaTodayIso(), locale) }),
    totalLabel: tx("total"),
    filters: sortFilter(sort, (c) => tr(COL_LABEL[c]), tr),
  });
  return exportResponse(doc, format, ctx);
}

export const GET = secureApi(GETHandler);
