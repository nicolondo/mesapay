import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { defaultLocale, isLocale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { monthRange } from "@/lib/erp/accounting";
import { loadStatements } from "@/lib/erp/reports";
import { statementsDoc } from "@/lib/erp/accountingExportDocs";
import { monthText } from "@/lib/export/headerText";
import { csvRemovedResponse, exportResponse, readExportFormat } from "@/lib/export/respond";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Estados de la pestaña Estados (`month=YYYY-MM`): resultados, situación
 * financiera y balance de comprobación del MES, con las mismas cifras que
 * la pantalla, en Excel (una hoja por estado) o PDF. Los estados formales
 * acumulados a una fecha de corte están en Reportes, con su propia
 * exportación. Mes inválido → 400; sin `format` o `format=csv` → 410.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const sp = new URL(req.url).searchParams;
  const format = readExportFormat(sp);
  if (format === null || format === "csv") return csvRemovedResponse();
  const month = sp.get("month") ?? "";
  const range = /^\d{4}-\d{2}$/.test(month) ? monthRange(month) : null;
  if (!range) return NextResponse.json({ error: "invalid" }, { status: 400 });
  const [statements, t, tx, localeValue] = await Promise.all([
    loadStatements(ctx.restaurantId, range),
    getTranslations("opErp"),
    getTranslations("accountingExport"),
    getLocale(),
  ]);
  const locale = isLocale(localeValue) ? localeValue : defaultLocale;
  const doc = statementsDoc(statements, {
    t: t as unknown as (key: string, values?: Record<string, string | number>) => string,
    month,
    period: monthText(month, locale),
    totalLabel: tx("total"),
  });
  return exportResponse(doc, format, ctx);
}

export const GET = secureApi(GETHandler);
