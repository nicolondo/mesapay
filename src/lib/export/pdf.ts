// PDF de un `ExportDoc` con la maquetación común de `@/lib/pdf/report` (la
// del reporte de ventas, #692): carta, cabecera con comercio, NIT, período,
// filtros y fecha de generación; tablas que se parten repitiendo encabezados;
// subtotales y totales destacados; negativos en rojo; «Página X de Y».
// Apaisado cuando alguna tabla tiene muchas columnas.
import { PdfReport } from "@/lib/pdf/report";
import { formatCell, formatGeneratedAt, type RenderContext } from "./render";
import { labelColumnOf, sectionsToRender, wantsLandscape, type ExportCell, type ExportDoc, type ExportSection } from "./reportDoc";

/**
 * Columnas de cifras sin un solo valor distinto de cero en el período (p. ej.
 * ReteICA en un comercio que no la practica). Si la tabla no cabe en la hoja,
 * el PDF las quita antes de partirla en bloques —y la nota dice cuáles—; si
 * cabe, salen todas. El Excel siempre las lleva.
 */
function emptyFigureColumns(section: ExportSection): number[] {
  if (section.rows.length === 0) return [];
  const zero = (c: ExportCell | undefined) =>
    !c || (c.k === "money" ? !c.cents : c.k === "int" || c.k === "dec" || c.k === "pct" ? !c.v : false);
  return section.columns
    .map((col, i) => ({ col, i }))
    .filter(({ col, i }) => col.kind !== "text" && col.kind !== "date" && section.rows.every((r) => zero(r.cells[i])))
    .map(({ i }) => i);
}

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

  for (const section of sectionsToRender(doc).flatMap((s) => [s, ...(s.additionalTables ?? [])])) {
    const note = section.note;
    if (section.rows.length === 0) {
      // Sin datos: los encabezados de la tabla y una fila que lo dice.
      if (section.columns.length === 0) {
        report.need(40);
        report.sectionTitle(section.title, note);
        report.paragraph(labels.noRows);
      } else {
        // Los encabezados de la tabla y, debajo, la frase a todo lo ancho.
        report.table({
          title: section.title,
          note,
          headers: section.columns.map((c) => c.header),
          numeric: section.columns.map((c) => c.kind !== "text"),
          rows: [],
        });
        report.paragraph(labels.noRows);
      }
      continue;
    }
    report.table({
      title: section.title,
      note,
      headers: section.columns.map((c) => c.header),
      numeric: section.columns.map((c) => c.kind !== "text"),
      // En encabezados, subtotales y totales una celda sin valor queda en blanco (no «—»).
      rows: section.rows.map((r) =>
        r.cells.map((cell) => (r.kind && r.kind !== "row" && isEmpty(cell) ? "" : formatCell(cell, ctx))),
      ),
      wrapCells: section.wrapCells,
      indentColumn: labelColumnOf(section),
      rowStyles: section.rows.map((r) => ({
        emphasis: r.kind && r.kind !== "row" ? r.kind : undefined,
        indent: r.level ?? 0,
      })),
      negativeInRed: !section.redColumns,
      redColumns: section.redColumns,
      emptyText: labels.emptyDash,
      optionalColumns: section.wrapCells ? [] : emptyFigureColumns(section),
      optionalNote: labels.omittedColumns,
    });
  }
  return report.finish();
}
