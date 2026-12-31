// Excel (.xlsx) de un `ExportDoc` — una hoja por sección.
//
// Cada hoja: bloque de encabezado (comercio, NIT, reporte, período, filtros,
// fecha de generación), títulos de columna en banda y con el panel
// congelado debajo, importes como NÚMEROS con el formato de moneda del país
// (negativos en rojo con signo), fechas como fechas, totales y subtotales en
// negrita, sangría y agrupación (esquema) en los reportes jerárquicos, y
// anchos medidos sobre el contenido. Los valores son los de la pantalla (no
// fórmulas): el archivo dice exactamente lo que el comercio vio.
import ExcelJS from "exceljs";
import { isZeroDecimalCurrency } from "@/lib/format";
import { civilDate, cleanText, currencySymbol, formatCell, formatGeneratedAt, type RenderContext } from "./render";
import { labelColumnOf, sectionsToRender, wantsLandscape, type ExportCell, type ExportDoc, type ExportRow, type ExportTable } from "./reportDoc";

const BAND = "FFEDEBE6";
const HEADING = "FFF6F4F0";
const TOTAL = "FFE4E1DA";
const MUTED = "FF6B6259";

/** Nombres de hoja válidos (≤ 31, sin `[]:*?/\`) y únicos. */
export function sheetName(title: string, used: Set<string>): string {
  const base = cleanText(title).replace(/[[\]:*?/\\]/g, " ").replace(/^'+|'+$/g, "").replace(/\s+/g, " ").trim().slice(0, 31) || "Hoja";
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    name = `${base.slice(0, 31 - suffix.length)}${suffix}`;
  }
  used.add(name.toLowerCase());
  return name;
}

function numFormats(ctx: RenderContext) {
  const symbol = currencySymbol(ctx.currency, ctx.locale).replace(/"/g, "");
  const num = isZeroDecimalCurrency(ctx.currency) ? "#,##0" : "#,##0.00";
  return {
    money: `"${symbol}" ${num};[Red]-"${symbol}" ${num}`,
    moneyWithCents: `"${symbol}" #,##0.00;[Red]-"${symbol}" #,##0.00`,
    int: "#,##0;[Red]-#,##0",
    dec: "#,##0.00;[Red]-#,##0.00",
    pct: "0.0%;[Red]-0.0%",
    date: ctx.locale === "en" ? "mm/dd/yyyy" : "dd/mm/yyyy",
  };
}

/**
 * Texto que Excel (o una hoja que lo reexporte a CSV) tomaría como fórmula
 * —empieza con `=`, `+`, `-`, `@`, tabulador o salto— va con `'` delante,
 * como en el Excel del análisis de ventas. Las celdas de texto llevan además
 * el formato `@`: al editarlas no se recalculan y un código o NIT conserva
 * sus ceros a la izquierda.
 */
export function safeText(v: string): string {
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

const TEXT_FMT = "@";

function cellValue(cell: ExportCell): ExcelJS.CellValue {
  switch (cell.k) {
    case "text":
      return cell.v ? safeText(cleanText(cell.v)) : null;
    case "money":
      return cell.cents === null ? null : cell.cents / 100;
    case "int":
    case "dec":
    case "pct":
      return cell.v;
    case "date":
      return cell.iso ? civilDate(cell.iso) : null;
  }
}

export async function renderXlsx(doc: ExportDoc, ctx: RenderContext): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "MESAPAY";
  wb.created = ctx.generatedAt;
  wb.title = cleanText(doc.title);
  const fmt = numFormats(ctx);
  const used = new Set<string>();
  const landscape = wantsLandscape(doc);
  const headerLines: { text: string; style: "name" | "title" | "meta" }[] = [
    { text: ctx.restaurantName, style: "name" },
    ...(ctx.taxId ? [{ text: `${ctx.labels.taxIdLabel}: ${ctx.taxId}`, style: "meta" as const }] : []),
    { text: doc.title, style: "title" },
    ...(doc.period ? [{ text: `${ctx.labels.period}: ${doc.period}`, style: "meta" as const }] : []),
    ...(doc.filters.length
      ? [{ text: `${ctx.labels.filters}: ${doc.filters.map((f) => `${f.label}: ${f.value}`).join(" · ")}`, style: "meta" as const }]
      : []),
    { text: `${ctx.labels.generated}: ${formatGeneratedAt(ctx)}`, style: "meta" },
  ];

  for (const section of sectionsToRender(doc)) {
    const ws = wb.addWorksheet(sheetName(section.title, used));
    // ── Encabezado del documento ──
    for (const line of headerLines) {
      const row = ws.addRow([safeText(cleanText(line.text))]);
      const cell = row.getCell(1);
      if (line.style === "name") cell.font = { bold: true, size: 14 };
      else if (line.style === "title") cell.font = { bold: true, size: 12 };
      else cell.font = { size: 10, color: { argb: MUTED } };
    }
    if (sectionsToRender(doc).length > 1 || section.note) {
      const sub = ws.addRow([safeText(cleanText(section.note ? `${section.title} — ${section.note}` : section.title))]);
      sub.getCell(1).font = { bold: true, size: 11 };
    }
    ws.addRow([]);

    // ── Títulos de columna ──
    const addHeaders = (table: ExportTable) => {
      const head = ws.addRow(table.columns.map((c) => safeText(cleanText(c.header))));
      head.font = { bold: true };
      head.alignment = { vertical: "middle", wrapText: true };
      table.columns.forEach((c, i) => {
        const cell = head.getCell(i + 1);
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BAND } };
        cell.border = { bottom: { style: "thin" } };
        if (c.kind !== "text") cell.alignment = { horizontal: "right", vertical: "middle", wrapText: true };
      });
      return head.number;
    };
    const headRow = addHeaders(section);
    ws.views = [{ state: "frozen", xSplit: 0, ySplit: headRow }];

    // ── Filas ──
    const firstText = labelColumnOf(section);
    const hierarchical = section.rows.some((r) => (r.level ?? 0) > 0);
    const addRow = (r: ExportRow, table: ExportTable) => {
      const row = ws.addRow(r.cells.map(cellValue));
      r.cells.forEach((cell, i) => {
        const target = row.getCell(i + 1);
        if (cell.k === "money") target.numFmt = cell.showCents ? fmt.moneyWithCents : fmt.money;
        else if (cell.k === "int") target.numFmt = fmt.int;
        else if (cell.k === "dec") target.numFmt = fmt.dec;
        else if (cell.k === "pct") target.numFmt = cell.precise
          ? (cell.approximate ? '"≈ "' : "") + "0.00##%" : fmt.pct;
        else if (cell.k === "date") target.numFmt = fmt.date;
        else {
          target.numFmt = TEXT_FMT;
          if (table.wrapCells) target.alignment = { wrapText: true, vertical: "top" };
        }
        // En una conciliación el signo negativo de un pago es normal.
        if (table.redColumns && target.numFmt) target.numFmt = target.numFmt.replace("[Red]", "");
      });
      const level = Math.min(7, r.level ?? 0);
      if (level > 0 && firstText >= 0) {
        row.getCell(firstText + 1).alignment = { indent: level };
      }
      if (hierarchical && level > 0) row.outlineLevel = level;
      if (r.kind === "heading" || r.kind === "subtotal" || r.kind === "total") {
        row.font = { bold: true };
        for (let i = 1; i <= table.columns.length; i++) {
          const target = row.getCell(i);
          if (r.kind === "heading") target.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADING } };
          if (r.kind === "subtotal") target.border = { top: { style: "thin" } };
          if (r.kind === "total") {
            target.fill = { type: "pattern", pattern: "solid", fgColor: { argb: TOTAL } };
            target.border = { top: { style: "thin" }, bottom: { style: "double" } };
          }
        }
      }
      for (const i of table.redColumns ?? []) {
        const cell = row.getCell(i + 1);
        cell.font = { ...cell.font, color: { argb: "FFB42318" } };
      }
    };
    if (section.rows.length === 0) {
      const row = ws.addRow([ctx.labels.noRows]);
      row.getCell(1).font = { italic: true, color: { argb: MUTED } };
    }
    section.rows.forEach((row) => addRow(row, section));
    for (const table of section.additionalTables ?? []) {
      ws.addRow([]);
      const title = ws.addRow([safeText(cleanText(table.title))]);
      title.font = { bold: true, size: 12 };
      if (table.note) ws.addRow([safeText(cleanText(table.note))]);
      addHeaders(table);
      table.rows.forEach((row) => addRow(row, table));
    }
    if (hierarchical) ws.properties.outlineProperties = { summaryBelow: false, summaryRight: false };
    // Filtro automático sólo en listas planas (en un estado financiero los
    // subtotales dejarían de cuadrar al filtrar).
    const plain = section.rows.every((r) => !r.kind || r.kind === "row");
    if (plain && section.rows.length > 1 && !section.additionalTables?.length) {
      ws.autoFilter = { from: { row: headRow, column: 1 }, to: { row: headRow + section.rows.length, column: section.columns.length } };
    }

    // ── Anchos ──
    const adjustWidths = (table: ExportTable) => table.columns.forEach((c, i) => {
      const indentExtra = i === firstText && hierarchical ? 4 : 0;
      const longest = Math.max(
        ...cleanText(c.header).split(" ").map((w) => w.length),
        Math.min(c.header.length, 18),
        ...table.rows.slice(0, 2000).map((r) => {
          const cell = r.cells[i];
          return cell ? formatCell(cell, ctx).length + ((r.level ?? 0) > 0 && i === firstText ? (r.level ?? 0) * 2 : 0) : 0;
        }),
      );
      const column = ws.getColumn(i + 1);
      const width = c.width ?? Math.min(c.kind === "text" ? 60 : 24, Math.max(10, longest + 2 + indentExtra));
      column.width = table === section ? width : Math.max(column.width ?? 0, width);
    });
    adjustWidths(section);
    section.additionalTables?.forEach(adjustWidths);

    // ── Impresión ──
    ws.pageSetup = {
      orientation: landscape ? "landscape" : "portrait",
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      printTitlesRow: section.additionalTables?.length ? undefined : `${headRow}:${headRow}`,
      margins: { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 },
    };
    ws.headerFooter = { oddFooter: `&L${cleanText(ctx.labels.footer).replace(/&/g, "&&")}&R&P / &N` };
  }
  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}
