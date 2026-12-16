// Adaptador: las secciones del reporte de ventas (`salesAnalysis/export`),
// que también usan los auxiliares de impuestos, al `ExportDoc` común. Así
// esos reportes salen en Excel y PDF con la misma cabecera y formatos.
import type { ExportCell as SalesCell, ExportSection as SalesSection } from "@/lib/salesAnalysis/export";
import type { CellKind, ExportCell, ExportSection } from "./reportDoc";

function cell(c: SalesCell): ExportCell {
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
      return { k: "text", v: c.value };
  }
}

/** Tipo de cada columna: el de su primera celda con valor (texto si no hay). */
function kinds(section: SalesSection): CellKind[] {
  return section.headers.map((_, i) => {
    for (const row of section.rows) {
      const c = row[i];
      if (!c) continue;
      const empty = c.kind === "money" ? c.cents === null : c.value === null;
      if (!empty) return cell(c).k;
    }
    return "text";
  });
}

export function fromSalesSections(sections: readonly SalesSection[]): ExportSection[] {
  return sections.map((s) => {
    const k = kinds(s);
    return {
      title: s.title,
      columns: s.headers.map((header, i) => ({ header, kind: k[i]! })),
      rows: s.rows.map((row) => ({ cells: row.map(cell) })),
    };
  });
}
