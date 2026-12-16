import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { defaultLocale, isLocale } from "@/i18n/config";
import { db } from "@/lib/db";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { BANK_SORT_COLUMNS, sortBankLines, type BankSortColumn } from "@/lib/erp/accountingClientSort";
import { bankDoc } from "@/lib/erp/accountingExportDocs";
import { centsToNumber } from "@/lib/erp/ledgerCents";
import { dayText, sortFilter } from "@/lib/export/headerText";
import { bogotaTodayIso } from "@/lib/bogota";
import { EXPORT_MAX_ROWS, csvRemovedResponse, exportResponse, readExportFormat } from "@/lib/export/respond";
import { sortFromSearchParams } from "@/lib/tableSort";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

const COL_LABEL: Record<BankSortColumn, string> = {
  date: "bankColDate",
  description: "bankColDescription",
  amount: "bankColAmount",
};

/**
 * Movimientos del extracto pendientes de conciliar, en Excel o PDF y con el
 * orden de la pantalla. La pestaña muestra los 200 más recientes; el
 * archivo lleva TODOS los pendientes (hasta el límite del formato, que
 * responde 413 si se supera). Sin `format` o `format=csv` → 410.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const sp = new URL(req.url).searchParams;
  const format = readExportFormat(sp);
  if (format === null || format === "csv") return csvRemovedResponse();
  const sort = sortFromSearchParams(BANK_SORT_COLUMNS, null, sp);
  const [rows, t, tx, localeValue] = await Promise.all([
    db.bankStatementLine.findMany({
      where: { restaurantId: ctx.restaurantId, status: "pending" },
      orderBy: [{ date: "desc" }, { id: "asc" }],
      select: { id: true, date: true, description: true, amountCents: true },
      // Una fila de más basta para que el límite del formato responda 413.
      take: EXPORT_MAX_ROWS.xlsx + 1,
    }),
    getTranslations("opErp"),
    getTranslations("accountingExport"),
    getLocale(),
  ]);
  const locale = isLocale(localeValue) ? localeValue : defaultLocale;
  const tr = t as unknown as (key: string, values?: Record<string, string | number>) => string;
  const lines = rows.map((l) => ({
    id: l.id,
    date: l.date.toISOString(),
    description: l.description,
    amountCents: centsToNumber(l.amountCents),
  }));
  const doc = bankDoc(sortBankLines(lines, sort, { locale }), {
    t: tr,
    period: tx("cutoffAt", { date: dayText(bogotaTodayIso(), locale) }),
    totalLabel: tx("total"),
    filters: sortFilter(sort, (c) => tr(COL_LABEL[c]), tr),
  });
  return exportResponse(doc, format, ctx);
}

export const GET = secureApi(GETHandler);
