import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import type { Locale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import {
  BUCKET_I18N_KEY,
  buildPartnerSummary,
  NO_SUPPLIER_ID,
  type PartnerSummary,
} from "@/lib/erp/reports/cartera";
import { loadPayablesDocs, loadReceivableDocs } from "@/lib/erp/reports/carteraQueries";
import { carteraDoc } from "@/lib/erp/reports/exportDocs";
import { csvRemovedResponse, exportResponse } from "@/lib/export/respond";
import { fmtIsoDate } from "@/app/operator/reportes/_components/fmt";
import { carteraQuery, searchParamsToObject } from "@/lib/erp/reports/params";
import { todayIso } from "@/lib/erp/reports/period";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];

/**
 * Cartera por tercero a una fecha de corte: `?vista=todas|cxc|cxp&hasta
 * [&format=xlsx|pdf]`. JSON `{ asOf, receivables: { enabled, partners, totals },
 * payables: { partners, totals } }` — siempre los dos lados (`vista` es
 * cosa de la pantalla). El archivo lleva lo que se ve: un lado con
 * `vista=cxc|cxp`, o los dos (cada uno en su hoja o sección) con `todas`;
 * por cobrar sólo si el comercio la tiene. `format=csv` → 410 (retirado).
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = carteraQuery.safeParse(searchParamsToObject(new URL(req.url).searchParams));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const q = parsed.data;
  // Enlaces viejos al CSV: 410 antes de consultar nada.
  if (q.format === "csv") return csvRemovedResponse();
  const asOf = q.hasta ?? todayIso();

  const [payableDocs, receivable] = await Promise.all([
    loadPayablesDocs(ctx.restaurantId, asOf),
    loadReceivableDocs(ctx.restaurantId, asOf),
  ]);
  const payables = buildPartnerSummary(payableDocs, asOf);
  const receivables = buildPartnerSummary(receivable.docs, asOf);

  if (q.format) {
    const [t, tx, locale] = await Promise.all([
      getTranslations("opCartera"),
      getTranslations("accountingExport"),
      getLocale(),
    ]);
    const partnerLabel = (p: PartnerSummary) =>
      p.partnerId === NO_SUPPLIER_ID ? t("noSupplier") : p.partnerName;
    // Lo que se ve: un lado (cxc / cxp) o los dos (por cobrar sólo si aplica).
    const sides = [
      ...(q.vista !== "cxp" && receivable.enabled
        ? [{ receivables: true, partners: receivables.partners, totalCents: receivables.totals.outstandingCents }]
        : []),
      ...(q.vista !== "cxc"
        ? [{ receivables: false, partners: payables.partners, totalCents: payables.totals.outstandingCents }]
        : []),
    ];
    const asOfText = fmtIsoDate(asOf, locale as Locale);
    const doc = carteraDoc(sides, {
      t,
      asOf,
      asOfText,
      period: tx("cutoffAt", { date: asOfText }),
      partnerLabel,
      bucketLabel: (b) => t(BUCKET_I18N_KEY[b]),
      totalLabel: tx("total"),
    });
    return exportResponse(doc, q.format, ctx);
  }

  return NextResponse.json({
    asOf,
    receivables: { enabled: receivable.enabled, ...receivables },
    payables,
  });
}

export const GET = secureApi(GETHandler);
