import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/lib/format";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { csvRemovedResponse, exportResponse } from "@/lib/export/respond";
import { reportPeriodText } from "@/lib/erp/reports/exportPeriod";
import { searchParamsToObject } from "@/lib/erp/reports/params";
import { loadSupplierCreditReport } from "@/lib/erp/reports/supplierCreditReportQueries";
import { parseSupplierCreditReportQuery } from "@/lib/erp/reports/supplierCreditReportParams";
import { supplierCreditDoc } from "@/lib/erp/reports/supplierCreditReportExport";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

/** Abre con Compras O con Contabilidad. */
const GATE: ModuleSlug[] = ["purchasing", "accounting"];

/**
 * Notas crédito de proveedores del período (`?desde&hasta&proveedor&tipo`):
 * sin `format`, JSON con los totales por tipo, proveedor, acuerdo y mes;
 * `format=xlsx|pdf`, la descarga (`csv` → 410, retirado).
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  const sp = new URL(req.url).searchParams;
  const format = sp.get("format");
  if (format !== null && format !== "csv" && format !== "xlsx" && format !== "pdf") {
    return NextResponse.json({ error: "invalid_format" }, { status: 400 });
  }
  if (format === "csv") return csvRemovedResponse();
  const query = parseSupplierCreditReportQuery(searchParamsToObject(sp));
  const report = await loadSupplierCreditReport(ctx.restaurantId, query.period, query);
  if (format === null) return NextResponse.json({ period: query.period, ...report });

  const [t, tRep, locale] = await Promise.all([
    getTranslations("opSupplierCredit"),
    getTranslations("opReportes"),
    getLocale(),
  ]);
  // El nombre del proveedor filtrado sale de las propias notas (del comercio de la sesión).
  const supplierName = query.supplierId
    ? (report.bySupplier.find((s) => s.supplierId === query.supplierId)?.name ?? null)
    : null;
  const doc = supplierCreditDoc(report, {
    t: t as unknown as (key: string, values?: Record<string, string | number>) => string,
    period: query.period,
    periodText: reportPeriodText(tRep, locale as Locale, query.period),
    filters: { supplierName, kind: query.kind },
    // El mismo rótulo de la columna Mes de la pantalla («nov 2026»).
    monthLabel: (m) =>
      formatDate(`${m}-01T12:00:00Z`, { locale: locale as Locale, dateStyle: undefined, timeStyle: undefined, month: "short", year: "numeric", timeZone: "UTC" }),
  });
  return exportResponse(doc, format === "pdf" ? "pdf" : "xlsx", ctx);
}

export const GET = secureApi(GETHandler);
