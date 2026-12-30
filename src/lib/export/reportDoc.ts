// Documento de exportación de los reportes de contabilidad — PURO.
//
// Cada reporte arma un `ExportDoc` con los MISMOS datos de la pantalla
// (mismos filtros y orden) y los textos ya traducidos; los renderizadores
// lo convierten en Excel (`xlsx.ts`) o PDF (`pdf.ts`). Así un reporte nuevo
// sólo decide QUÉ va; el CÓMO (formatos de celda, encabezados, saltos,
// totales) es común y coherente en todos.

/** Celda tipada: el Excel guarda números y fechas de verdad, el PDF los formatea. */
export type ExportCell =
  | { k: "text"; v: string | null }
  /** Importe en centavos de la moneda del comercio. */
  | { k: "money"; cents: number | null; showCents?: boolean }
  /** Fecha `YYYY-MM-DD` o ISO completa. */
  | { k: "date"; iso: string | null }
  | { k: "int"; v: number | null }
  /** Número con dos decimales (tasas, cantidades). */
  | { k: "dec"; v: number | null }
  /** Fracción (0,25 = 25 %). */
  | { k: "pct"; v: number | null; precise?: boolean; approximate?: boolean };

export type CellKind = ExportCell["k"];

/**
 * `heading`: encabezado de grupo (sección del estado financiero, cuenta del
 * libro mayor); `subtotal`/`total`: en negrita. `level`: profundidad de la
 * jerarquía (sangría y agrupación en el Excel).
 */
export type RowKind = "row" | "heading" | "subtotal" | "total";

export type ExportRow = { cells: ExportCell[]; kind?: RowKind; level?: number };

export type ExportColumn = {
  header: string;
  kind: CellKind;
  /** Ancho sugerido en caracteres (Excel); sin él se mide el contenido. */
  width?: number;
};

export type ExportTable = {
  /** Título visible (PDF) y nombre de la hoja (Excel, recortado a 31). */
  title: string;
  note?: string;
  /** Conservar identificadores y descripciones completos en tablas anchas. */
  wrapCells?: boolean;
  /** Si se indica, sólo estas columnas se resaltan en rojo, sin depender del signo. */
  redColumns?: number[];
  columns: ExportColumn[];
  rows: ExportRow[];
  /** Columna que lleva la sangría de la jerarquía (por defecto la primera de texto). */
  labelColumn?: number;
};

/** Tablas con sus propios encabezados bajo la principal, en la misma hoja. */
export type ExportSection = ExportTable & { additionalTables?: ExportTable[] };

/**
 * Secciones a dibujar: las del documento, o —si un reporte no trae ninguna—
 * una con su título y la nota «sin datos». Un .xlsx sin hojas es un libro
 * dañado para Excel; un archivo vacío siempre debe abrir.
 */
export function sectionsToRender(doc: Pick<ExportDoc, "title" | "sections">): ExportSection[] {
  return doc.sections.length ? doc.sections : [{ title: doc.title, columns: [], rows: [] }];
}

/** Índice de la columna con sangría de una sección. */
export function labelColumnOf(section: Pick<ExportSection, "columns" | "labelColumn">): number {
  return section.labelColumn ?? section.columns.findIndex((c) => c.kind === "text");
}

export type ExportFormat = "xlsx" | "pdf";

/** Filtro visible en la cabecera del archivo («Proveedor: Lácteos S.A.»). */
export type ExportFilter = { label: string; value: string };

export type ExportDoc = {
  /** Base del nombre de archivo, sin comercio ni extensión: `pyg-2026-11`. */
  fileBase: string;
  /** Nombre del reporte, traducido. */
  title: string;
  /** Período ya formateado («1 de nov. de 2026 – 30 de nov. de 2026»). */
  period?: string | null;
  /** Filtros aplicados que cambian lo que se ve (etiqueta → valor). */
  filters: ExportFilter[];
  sections: ExportSection[];
  /** Apaisado para tablas anchas; por defecto se decide por columnas. */
  landscape?: boolean;
};

export const text = (v: string | null | undefined): ExportCell => ({ k: "text", v: v ?? null });
/** `-0` (p. ej. `-consumo` con consumo 0) se guarda como 0: nunca «-$ 0». */
const noNegZero = (n: number | null | undefined): number | null => (n == null ? null : n === 0 ? 0 : n);
export const money = (cents: number | null | undefined): ExportCell => ({ k: "money", cents: noNegZero(cents) });
export const date = (iso: string | Date | null | undefined): ExportCell => ({
  k: "date",
  iso: iso == null ? null : iso instanceof Date ? iso.toISOString() : iso,
});
export const int = (v: number | null | undefined): ExportCell => ({ k: "int", v: noNegZero(v) });
export const pct = (v: number | null | undefined): ExportCell => ({ k: "pct", v: noNegZero(v) });
export const dec = (v: number | null | undefined): ExportCell => ({ k: "dec", v: noNegZero(v) });

export const col = (header: string, kind: CellKind, width?: number): ExportColumn => ({ header, kind, width });

/** Filas de datos de todo el documento (para los límites de tamaño). */
export function docRowCount(doc: Pick<ExportDoc, "sections">): number {
  return doc.sections.reduce((sum, s) => sum + s.rows.length +
    (s.additionalTables ?? []).reduce((n, table) => n + table.rows.length, 0), 0);
}

/** Apaisado si alguna tabla tiene muchas columnas (o si el reporte lo pide). */
export function wantsLandscape(doc: Pick<ExportDoc, "sections" | "landscape">): boolean {
  if (doc.landscape !== undefined) return doc.landscape;
  return doc.sections.some((s) => s.columns.length > 6 || s.additionalTables?.some((t) => t.columns.length > 6));
}

/**
 * Nombre de archivo descriptivo y seguro: `pyg-2026-11-casa-teresita.xlsx`.
 * Sólo [a-z0-9-] (sin tildes, comillas ni rutas), sin guiones repetidos y
 * con tope de largo; un comercio sin nombre usable no agrega nada.
 */
export function exportFilename(fileBase: string, restaurantName: string, format: ExportFormat): string {
  const slug = (value: string, max: number) =>
    value
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, max)
      .replace(/-+$/g, "");
  const parts = [slug(fileBase, 80) || "reporte", slug(restaurantName, 40)].filter(Boolean);
  return `${parts.join("-")}.${format}`;
}
