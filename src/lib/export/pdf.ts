// PDF de un `ExportDoc` con la maquetación común de `@/lib/pdf/report` (la
// del reporte de ventas, #692): carta, cabecera con comercio, NIT, período,
// filtros y fecha de generación; tablas que se parten repitiendo encabezados;
// subtotales y totales destacados; negativos en rojo; «Página X de Y».
// Apaisado cuando alguna tabla tiene muchas columnas.
import { PdfReport } from "@/lib/pdf/report";
import { formatCell, formatGeneratedAt, type RenderContext } from "./render";
import { labelColumnOf, wantsLandscape, type ExportCell, type ExportDoc } from "./reportDoc";

const isEmpty = (cell: ExportCell) =>
  cell.k === "money" ? cell.cents === null : cell.k === "date" ? cell.iso === null : cell.v === null || cell.v === "";

export async function renderPdf(doc: ExportDoc, ctx: RenderContext): Promise<Uint8Array> {
  const { labels } = ctx;
  const generated = formatGeneratedAt(ctx);
  const report = await PdfReport.create(
    {
      running: `${ctx.restaurantName} · ${doc.title}`,
      runningRight: doc.period ?? undefined,
      footer: `${labels.footer} · ${labels.generated}: ${generated}`,
      page: labels.page,
      continued: labels.continued,
      moreColumns: labels.moreColumns,
    },
    { title: `${doc.title} · ${ctx.restaurantName}` },
    { landscape: wantsLandscape(doc) },
  );
  const meta: [string, string[]][] = [];
  if (ctx.taxId) meta.push([labels.taxIdLabel, [ctx.taxId]]);
  if (doc.period) meta.push([labels.period, [doc.period]]);
  if (doc.filters.length) meta.push([labels.filters, doc.filters.map((f) => `${f.label}: ${f.value}`)]);
  meta.push([labels.generated, [generated]]);
  report.header({ eyebrow: ctx.restaurantName, title: doc.title, meta });

  for (const section of doc.sections) {
    if (section.rows.length === 0) {
      report.need(40);
      report.sectionTitle(section.title, section.note);
      report.paragraph(labels.noRows);
      continue;
    }
    report.table({
      title: section.title,
      note: section.note,
      headers: section.columns.map((c) => c.header),
      numeric: section.columns.map((c) => c.kind !== "text"),
      // En encabezados, subtotales y totales una celda sin valor queda en blanco (no «—»).
      rows: section.rows.map((r) =>
        r.cells.map((cell) => (r.kind && r.kind !== "row" && isEmpty(cell) ? "" : formatCell(cell, ctx))),
      ),
      indentColumn: labelColumnOf(section),
      rowStyles: section.rows.map((r) => ({
        emphasis: r.kind && r.kind !== "row" ? r.kind : undefined,
        indent: r.level ?? 0,
      })),
      negativeInRed: true,
      emptyText: labels.emptyDash,
    });
  }
  return report.finish();
}
