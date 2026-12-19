import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { defaultLocale, isLocale } from "@/i18n/config";
import { db } from "@/lib/db";
import { getCurrencyForCountry } from "@/lib/billing/countries";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { attachmentResponse, csvRemovedResponse, exportResponse, tooLargeResponse } from "@/lib/export/respond";
import { exportFilename } from "@/lib/export/reportDoc";
import { searchParamsToObject } from "@/lib/erp/reports/params";
import { todayIso } from "@/lib/erp/reports/period";
import {
  applySupplierReportView,
  paginateSupplierRows,
  parseSupplierReportQuery,
  supplierReportTotals,
} from "@/lib/erp/reports/supplierReport";
import { supplierReportDoc, supplierReportXlsx } from "@/lib/erp/reports/supplierReportExport";
import { loadSupplierReportRows } from "@/lib/erp/reports/supplierReportQueries";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

/** Abre con Compras O con Contabilidad: mismo criterio que la pantalla. */
const GATE: ModuleSlug[] = ["purchasing", "accounting"];

/**
 * Informe de proveedores con los MISMOS parámetros de la pantalla
 * (`?periodo&desde&hasta&base&gastos&q&condicion&orden&dir&pagina`):
 *
 *  · sin `format`: JSON con la página pedida, los totales de lo filtrado y
 *    el período resuelto;
 *  · `format=xlsx` / `format=pdf`: TODAS las filas filtradas y ordenadas
 *    (sin paginar), ver `supplierReportExport.ts`. `format=csv` → 410.
 *
 * Sólo administración del comercio (`getErpContext`: operador, admin de
 * grupo o de plataforma); el mesero recibe 401, como en Compras y Reportes.
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const sp = new URL(req.url).searchParams;
  const format = sp.get("format");
  if (format !== null && format !== "csv" && format !== "xlsx" && format !== "pdf") {
    return NextResponse.json({ error: "invalid_format" }, { status: 400 });
  }
  if (format === "csv") return csvRemovedResponse();
  const today = todayIso();
  const query = parseSupplierReportQuery(searchParamsToObject(sp), today);
  const all = await loadSupplierReportRows(ctx.restaurantId, query, today);
  const rows = applySupplierReportView(all, query);
  const totals = supplierReportTotals(rows, query.period.months);

  if (format === null) {
    return NextResponse.json({
      period: query.period,
      basis: query.basis,
      includeExpenses: query.includeExpenses,
      totals,
      ...paginateSupplierRows(rows, query.page),
    });
  }

  const [t, localeValue, tenant, currency] = await Promise.all([
    getTranslations("opSupplierReport"),
    getLocale(),
    db.restaurant.findUnique({
      where: { id: ctx.restaurantId },
      select: { name: true, legalName: true, taxId: true },
    }),
    getCurrencyForCountry(ctx.country),
  ]);
  const exportCtx = {
    t,
    locale: isLocale(localeValue) ? localeValue : defaultLocale,
    currency,
    business: { name: tenant?.legalName ?? tenant?.name ?? "", taxId: tenant?.taxId ?? null },
    query,
  };

  // Mismo documento (y mismo límite de filas) para los dos formatos; el Excel
  // conserva su hoja «Información» propia.
  const doc = supplierReportDoc(rows, totals, exportCtx);
  const tooLarge = tooLargeResponse(doc, format);
  if (tooLarge) return tooLarge;
  if (format === "pdf") return exportResponse(doc, "pdf", ctx);
  const body = await supplierReportXlsx(rows, totals, exportCtx);
  return attachmentResponse(new Uint8Array(body), "xlsx", exportFilename(doc.fileBase, tenant?.name ?? "", "xlsx"));
}

export const GET = secureApi(GETHandler);
