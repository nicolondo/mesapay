// PDF imprimible de la VISTA ACTUAL del análisis de ventas: los mismos
// números que la pantalla y el Excel (secciones de `buildExportSections`),
// compuestos con la maquetación común de `@/lib/pdf/report`. Aquí sólo se
// decide QUÉ va y en qué orden; el CÓMO (página, cabeceras, tablas, saltos,
// pie) es del módulo compartido.
import { formatDate, formatMoney, formatNumber, formatPercent, numberFormatter } from "@/lib/format";
import { PdfReport, type KpiTile } from "@/lib/pdf/report";
import { deltaTone, KPI_POLARITY, variation } from "./compare";
import {
  EXPORT_FILTER_MAX_PRODUCT_NAMES,
  EXPORT_PDF_MAX_ROWS_PER_SECTION,
  type ExportCell,
  type ExportContext,
  type ExportSection,
} from "./export";
import { categoryName, dimName, dimValueLabel, periodLabel } from "./dimLabels";
import { buildTrend } from "./trend";
import { bucketLabel, fmtMinutes, fmtPercent, fmtRange } from "./labels";
import type { KpiKey } from "./metrics";
import type { SalesAnalysis } from "./types";

type Ctx = ExportContext & { currency: string; generatedAt?: Date };

function formatCell(c: ExportCell, ctx: Ctx): string {
  const { t, locale, currency } = ctx;
  switch (c.kind) {
    case "money":
      return c.cents === null ? t("emptyDash") : formatMoney(c.cents, { currency, locale });
    case "int":
      return c.value === null ? t("emptyDash") : formatNumber(c.value, { locale });
    case "dec":
      return c.value === null ? t("emptyDash") : formatNumber(c.value, { locale, minimumFractionDigits: 2, maximumFractionDigits: 2 });
    case "pct":
      return c.value === null ? t("emptyDash") : formatPercent(c.value, { locale });
    case "text":
      return c.value === null ? t("emptyDash") : c.value;
  }
}

/** Filtros aplicados, uno por línea y con los nombres (no «2 productos»). */
export function appliedFilterLines(a: SalesAnalysis, ctx: Pick<ExportContext, "t" | "locale" | "counterMode">): string[] {
  const { t, locale, counterMode } = ctx;
  const labelCtx = { t, locale, options: a.options, counterMode };
  const names = (values: string[]) => {
    const shown = values.slice(0, EXPORT_FILTER_MAX_PRODUCT_NAMES * 2);
    const more = values.length - shown.length;
    return shown.join(", ") + (more > 0 ? ` ${t("export.filtersMore", { count: more })}` : "");
  };
  const lines: string[] = [];
  for (const d of a.filters.dimOrder) {
    const v = a.filters.dims[d];
    if (v === undefined) continue;
    if (d === "producto" && Array.isArray(v)) {
      lines.push(`${dimName(d, t)}: ${names(v.map((id) => a.options.products.find((p) => p.id === id)?.name ?? t("unknownValue")))}`);
    } else if (d === "categoria" && Array.isArray(v)) {
      lines.push(`${dimName(d, t)}: ${names(v.map((id) => {
        const c = a.options.categories.find((x) => x.id === id);
        return c ? categoryName(c, t) : t("unknownValue");
      }))}`);
    } else {
      lines.push(`${dimName(d, t)}: ${dimValueLabel(d, v as never, labelCtx)}`);
    }
  }
  return lines;
}

type KpiSpec = { key: KpiKey; label: string; kind: "money" | "int" | "dec" | "minutes" };

/** Los indicadores de KpiGrid, en el mismo orden y con las mismas etiquetas. */
function kpiSpecs(a: SalesAnalysis, t: ExportContext["t"]): KpiSpec[] {
  return [
    { key: "netCents", label: t("kpi.net"), kind: "money" },
    { key: "grossCents", label: t("kpi.gross"), kind: "money" },
    { key: "taxCents", label: t("kpi.tax"), kind: "money" },
    { key: "tipCents", label: t("kpi.tips"), kind: "money" },
    { key: "discountsAndCompsCents", label: t("kpi.discountsComps"), kind: "money" },
    { key: "returnsCents", label: t("kpi.returns"), kind: "money" },
    { key: "orders", label: t("kpi.orders"), kind: "int" },
    { key: "diners", label: t("kpi.diners"), kind: "int" },
    { key: "avgTicketCents", label: a.itemFilter ? t("kpi.avgPerOrderItem") : t("kpi.avgTicket"), kind: "money" },
    { key: "avgPerDinerCents", label: t("kpi.avgPerDiner"), kind: "money" },
    { key: "unitsPerOrder", label: t("kpi.unitsPerOrder"), kind: "dec" },
    { key: "medianTableMinutes", label: t("kpi.tableTime"), kind: "minutes" },
  ];
}

/** «Últimos 30 días · 9 de oct al 7 de nov»; un rango a mano no se repite. */
function periodText(label: string, range: string) {
  return label === range ? range : `${label} · ${range}`;
}

export async function renderSalesAnalysisPdf(
  analysis: SalesAnalysis,
  sections: ExportSection[],
  ctx: Ctx,
): Promise<Uint8Array> {
  const { t, locale, currency, restaurantName } = ctx;
  const generatedAt = ctx.generatedAt ?? new Date();
  const title = t("title");
  const range = fmtRange(analysis.range, locale);
  const report = await PdfReport.create({
    running: `${restaurantName} · ${title}`,
    runningRight: range,
    footer: t("export.pdfBrandFooter", { name: restaurantName }),
    page: (page, total) => t("export.pdfPage", { page, total }),
    continued: (name) => t("export.pdfContinued", { title: name }),
    moreColumns: (name) => t("export.pdfMoreColumns", { title: name }),
  }, { title: `${title} · ${restaurantName} · ${range}` });

  // ── Cabecera de la primera página ──────────────────────────────────────
  const filters = appliedFilterLines(analysis, ctx);
  report.header({
    eyebrow: restaurantName,
    title,
    meta: [
      [t("periodLabel"), [periodText(periodLabel(analysis.filters, t, locale), range)]],
      ...(analysis.compareRange ? [[t("export.pdfComparedWith"), [fmtRange(analysis.compareRange, locale)]] as [string, string[]]] : []),
      [t("export.appliedFiltersTitle"), filters.length ? filters : [t("export.pdfNoFilters")]],
      [t("export.pdfGeneratedLabel"), [formatDate(generatedAt, { locale, timeZone: "America/Bogota" })]],
    ],
  });

  // ── Indicadores ────────────────────────────────────────────────────────
  const compareKpis = analysis.compareKpis;
  const value = (spec: KpiSpec, v: number) => spec.kind === "money" ? formatMoney(v, { currency, locale })
    : spec.kind === "minutes" ? fmtMinutes(v, { h: t("unitHours"), min: t("unitMinutes") })
    : spec.kind === "dec" ? formatNumber(v, { locale, minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : formatNumber(v, { locale });
  const tiles: KpiTile[] = kpiSpecs(analysis, t).map((spec) => {
    const cur = analysis.kpis[spec.key] as number | null;
    const tile: KpiTile = { label: spec.label, value: cur === null ? t("notApplicable") : value(spec, cur), muted: cur === null };
    if (!compareKpis) return tile;
    const prev = compareKpis[spec.key] as number | null;
    const d = cur === null || prev === null ? null : variation(cur, prev);
    if (d === null || prev === null) return { ...tile, delta: { empty: t("emptyDash") } };
    const flat = Math.abs(d) < 0.0005;
    return {
      ...tile,
      delta: {
        direction: flat ? "flat" : d > 0 ? "up" : "down",
        tone: deltaTone(d, KPI_POLARITY[spec.key]),
        text: `${flat ? "" : d > 0 ? "+" : "−"}${fmtPercent(Math.abs(d), locale)}`,
        detail: t("export.pdfVsValue", { value: value(spec, prev) }),
      },
    };
  });
  report.kpiGrid(t("export.kpiSection"), tiles, compareKpis && analysis.compareRange
    ? t("export.pdfDeltaNote", { range: fmtRange(analysis.compareRange, locale) })
    : undefined);

  // ── Gráfica de tendencia (o «sin ventas») ──────────────────────────────
  const points = buildTrend({
    rows: analysis.current.trend,
    range: analysis.range,
    compareRows: analysis.compare?.trend ?? null,
    compareRange: analysis.compareRange,
    granularity: analysis.granularity,
    cutoffHour: analysis.cutoffHour,
  });
  if (analysis.kpis.orders === 0) {
    report.paragraph(t("emptyPeriod"));
  } else if (points.length >= 2 && points.some((p) => p.netCents > 0 || (p.compareNetCents ?? 0) > 0)) {
    const compact = numberFormatter(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol", notation: "compact", maximumFractionDigits: 1 });
    report.barChart({
      title: t("export.trendChart"),
      points: points.map((p) => ({
        label: bucketLabel(p.bucket, analysis.granularity, locale).short,
        value: p.netCents,
        compare: p.compareNetCents,
      })),
      formatTick: (cents) => compact.format(cents / 100),
      legend: analysis.compare ? { current: t("trend.current"), compare: t("trend.compare") } : undefined,
    });
  }

  // ── Tablas: lo importante primero, el detalle al final ─────────────────
  const table = (section: ExportSection, opts: { note?: string; groups?: { cols: number[]; title: string }[] } = {}) => {
    const rows = section.rows.slice(0, EXPORT_PDF_MAX_ROWS_PER_SECTION);
    report.table({
      title: section.title,
      note: opts.note,
      headers: section.headers,
      rows: rows.map((r) => r.map((c) => formatCell(c, ctx))),
      numeric: section.headers.map((_, i) => rows.some((r) => r[i] && r[i]!.kind !== "text")),
      emptyText: t("emptyDash"),
      groups: opts.groups,
    });
    if (section.rows.length > rows.length) {
      report.paragraph(t("export.rowLimitNote", { count: EXPORT_PDF_MAX_ROWS_PER_SECTION }), 7.5);
    }
  };
  const byKey = new Map(sections.map((s) => [s.key, s]));
  for (const key of ["products", "categories", "modifiers", "team", "methods", "channels", "tables"]) {
    const section = byKey.get(key);
    if (!section?.rows.length) continue;
    if (key === "products" && analysis.engineering) {
      // Con recetas son 13 columnas: ventas por un lado y costo y margen
      // (ingeniería de menú) por otro, cada uno con el producto.
      const n = section.headers.length;
      const cost = [n - 4, n - 3, n - 2, n - 1];
      table(section, { groups: [
        { cols: section.headers.map((_, i) => i).filter((i) => !cost.includes(i)), title: section.title },
        { cols: [0, 1, ...cost], title: t("eng.title") },
      ] });
    } else table(section);
  }
  // Detalle por día (u hora/semana/mes): sólo los tramos con movimiento.
  const trend = byKey.get("trend");
  if (trend) {
    const active = trend.rows.filter((row) => row.slice(1).some((c) =>
      (c.kind === "money" && (c.cents ?? 0) !== 0) || ((c.kind === "int" || c.kind === "dec") && (c.value ?? 0) !== 0)));
    if (active.length) table({ ...trend, rows: active }, { note: active.length < trend.rows.length ? t("export.pdfActiveOnly") : undefined });
  }
  const orders = byKey.get("orders");
  if (orders?.rows.length) {
    const time = (cell: ExportCell): ExportCell => cell.kind === "text" && cell.value && !Number.isNaN(Date.parse(cell.value))
      ? { kind: "text", value: formatDate(cell.value, { locale, timeZone: "America/Bogota", dateStyle: undefined, timeStyle: "short" }) }
      : cell;
    // 11 columnas: la cuenta (horas, mesa, mesero, comensales, unidades) y
    // sus importes y medios de pago, las dos con el código de la cuenta.
    table({ ...orders, rows: orders.rows.map((r) => [time(r[0]!), time(r[1]!), ...r.slice(2)]) }, { groups: [
      { cols: [2, 0, 1, 3, 4, 5, 6], title: orders.title },
      { cols: [2, 7, 8, 9, 10], title: t("export.pdfOrderAmounts", { title: orders.title }) },
    ] });
  }
  const heatmap = byKey.get("heatmap");
  if (heatmap?.rows.length) table(heatmap);

  return report.finish();
}
