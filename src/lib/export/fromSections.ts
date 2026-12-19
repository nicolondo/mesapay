// Adaptador: las secciones del reporte de ventas (`salesAnalysis/export`),
// que también usan los auxiliares de impuestos, al `ExportDoc` común. Así
// esos reportes salen en Excel y PDF con la misma cabecera y formatos.
import type { ExportCell as SalesCell, ExportSection as SalesSection } from "@/lib/salesAnalysis/export";
import type { CellKind, ExportCell, ExportSection } from "./reportDoc";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function cell(c: SalesCell, kind: CellKind): ExportCell {
  switch (c.kind) {
    case "money":
      return { k: "money", cents: c.cents };
    case "int":
      return { k: "int", v: c.value };
    case "dec":
      return { k: "dec", v: c.value };
    case "pct":
      return { k: "pct", v: c.value };
    case "text":
      // Columna de fechas: fecha de verdad en el Excel y dd/mm/aaaa en el PDF.
      return kind === "date" ? { k: "date", iso: c.value } : { k: "text", v: c.value };
  }
}

const isEmpty = (c: SalesCell) => (c.kind === "money" ? c.cents === null : c.value === null || c.value === "");

/**
 * Tipo de cada columna: el de su primera celda con valor (texto si no hay).
 * Una columna de texto cuyos valores son TODOS días ISO (`2026-11-03`) es
 * una columna de fechas (el formato de ventas no tiene tipo fecha).
 */
function kinds(section: SalesSection): CellKind[] {
  return section.headers.map((_, i) => {
    const filled = section.rows.map((row) => row[i]).filter((c): c is SalesCell => !!c && !isEmpty(c));
    if (filled.length === 0) return "text";
    const first = filled[0]!;
    if (first.kind === "text" && filled.every((c) => c.kind === "text" && ISO_DAY.test(c.value ?? ""))) return "date";
    return cell(first, "text").k;
  });
}

export function fromSalesSections(sections: readonly SalesSection[]): ExportSection[] {
  return sections.map((s) => {
    const k = kinds(s);
    return {
      title: s.title,
      columns: s.headers.map((header, i) => ({ header, kind: k[i]! })),
      rows: s.rows.map((row) => ({ cells: row.map((c, i) => cell(c, k[i]!)) })),
    };
  });
}
