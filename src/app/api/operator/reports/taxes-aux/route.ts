import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { z } from "zod";
import { defaultLocale, isLocale } from "@/i18n/config";
import { getErpContext, isDenied } from "@/lib/erp/access";
import { auxTotals } from "@/lib/erp/reports/auxRows";
import { csvRemovedResponse, exportResponse } from "@/lib/export/respond";
import { fromSalesSections } from "@/lib/export/fromSections";
import type { ExportDoc } from "@/lib/export/reportDoc";
import { reportPeriodText } from "@/lib/erp/reports/exportPeriod";
import { isDrillId } from "@/lib/erp/reports/drillState";
import { baseReportQuery, periodFromQuery, searchParamsToObject } from "@/lib/erp/reports/params";
import { currentMonthPeriod, todayIso } from "@/lib/erp/reports/period";
import { makeSourceLabel } from "@/lib/erp/reports/labels";
import { practicedExport } from "@/lib/erp/reports/practicedExport";
import { practicedKinds } from "@/lib/erp/reports/practicedRetentions";
import { paginate } from "@/lib/erp/reports/taxesDrill";
import { allTaxesSections, auxRowsSection } from "@/lib/erp/reports/taxesExport";
import { makeTaxesExportLabels } from "@/lib/erp/reports/taxesLabels";
import { auxRowsForNode, loadTaxesDrillBase, taxChecks } from "@/lib/erp/reports/taxesDrillReport";
import { businessDayStartLabel } from "@/lib/erp/reports/taxesPeriod";
import type { ModuleSlug } from "@/lib/modules";

export const dynamic = "force-dynamic";

const GATE: ModuleSlug[] = ["accounting"];
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const ALL = "todo";

const query = baseReportQuery.omit({ format: true }).extend({
  nodo: z.string().refine((v) => v === ALL || isDrillId(v)),
  page: z.coerce.number().int().min(1).max(100_000).optional(),
  size: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
  format: z.enum(["xlsx", "pdf", "csv"]).optional(),
});

/**
 * AUXILIARES de «Impuestos del período» (nivel 3 del despliegue y filas de
 * las revisiones): `?desde&hasta&nodo=<id>[&page&size][&format=xlsx|pdf]`.
 * Mismo período y misma foto de datos que la página (`loadTaxesDrillBase`
 * con caché de 60 s), así las filas suman exactamente el renglón que se
 * abrió.
 *
 *  · `nodo`: un renglón de nivel 2 (`inc-ventas-8`, `iva-libro-sale`),
 *    uno de «otros» (`otros-retefuente-favor`) o una revisión
 *    (`alerta-sinFactura`). `todo` sólo con `format` (todo el despliegue).
 *  · JSON paginado: `{ period, node, kind, page, pages, size, total,
 *    totals: { count, amountCents, baseCents }, rows }` — `totals` es sobre
 *    TODAS las filas, no sólo la página.
 *  · Excel / PDF: todas las filas del renglón (o todo el despliegue).
 *    `format=csv` → 410 (retirado).
 */
async function GETHandler(req: Request) {
  const ctx = await getErpContext(GATE);
  if (isDenied(ctx)) {
    return NextResponse.json({ error: ctx.error }, { status: ctx.status });
  }
  const parsed = query.safeParse(searchParamsToObject(new URL(req.url).searchParams));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const q = parsed.data;
  // Enlaces viejos al CSV: 410 antes de consultar nada.
  if (q.format === "csv") return csvRemovedResponse();
  if (q.nodo === ALL && !q.format) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const today = todayIso();
  const period = periodFromQuery(q.desde || q.hasta || q.anio ? q : currentMonthPeriod(today), today);
  if (!period) {
    return NextResponse.json({ error: "invalid" }, { status: 400 });
  }
  const base = await loadTaxesDrillBase(ctx.restaurantId, { desde: period.desde, hasta: period.hasta }, { useCache: true });

  const node = q.nodo === ALL ? null : auxRowsForNode(base, q.nodo);
  if (q.nodo !== ALL && !node) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  if (q.format) {
    const [t, tDrill, tErp, tRep, localeValue] = await Promise.all([
      getTranslations("opImpuestosRep"),
      getTranslations("opReportDrill"),
      getTranslations("opErp"),
      getTranslations("opReportes"),
      getLocale(),
    ]);
    const locale = isLocale(localeValue) ? localeValue : defaultLocale;
    const labels = makeTaxesExportLabels(t, tDrill, tErp, locale);
    const sections = node
      ? [auxRowsSection(t("xlsxAux"), node.rows, labels)]
      : allTaxesSections(base.drill, base.facts, taxChecks(base), labels);
    // Con hora de corte, la cabecera dice dónde empieza y termina cada día.
    const dayStart = businessDayStartLabel(base.tenant.cutoffHour, locale);
    const doc: ExportDoc = {
      fileBase: `impuestos-auxiliares-${period.desde}-a-${period.hasta}${node ? `-${q.nodo}` : ""}`,
      title: t("title"),
      period: reportPeriodText(tRep, locale, period),
      filters: dayStart ? [{ label: t("businessDayLabel"), value: t("businessDayValue", { hour: dayStart }) }] : [],
      sections: fromSalesSections(sections),
    };
    if (!node) {
      for (const kind of practicedKinds) {
        const section = base.practiced[kind];
        if (section.rows.length || section.pending.length || section.movements.length) {
          doc.sections.push(practicedExport(section, locale, t, tRep, makeSourceLabel(tErp)));
        }
      }
    }
    return exportResponse(doc, q.format, ctx);
  }

  const size = q.size ?? DEFAULT_PAGE_SIZE;
  const page = paginate(node!.rows, q.page ?? 1, size);
  return NextResponse.json({
    period: { desde: period.desde, hasta: period.hasta },
    node: q.nodo,
    kind: node!.kind,
    page: page.page,
    pages: page.pages,
    size,
    total: node!.rows.length,
    totals: auxTotals(node!.rows),
    rows: page.rows,
  });
}

export const GET = secureApi(GETHandler);
