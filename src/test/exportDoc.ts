// Ayudas de prueba para los documentos de exportación (`ExportDoc`): las
// filas como valores planos para comparar sin repetir la forma de cada celda.
import { createTranslator } from "next-intl";
import es from "../../messages/es.json";
import type { RenderContext } from "@/lib/export/render";
import type { ExportCell, ExportSection } from "@/lib/export/reportDoc";

/** Valor crudo de una celda: texto, centavos, fecha ISO o número. */
export function cellValue(c: ExportCell): string | number | null {
  switch (c.k) {
    case "money":
      return c.cents;
    case "date":
      return c.iso;
    default:
      return c.v;
  }
}

/** Filas de una sección como `[tipo, ...valores]` (`row` si no lo dice). */
export function plainRows(section: Pick<ExportSection, "rows">): (string | number | null)[][] {
  return section.rows.map((r) => [r.kind ?? "row", ...r.cells.map(cellValue)]);
}

/** Traductor de prueba: devuelve la clave (y los valores, si los hay). */
export const keyT = (key: string, values?: Record<string, string | number>): string =>
  values ? `${key}(${Object.values(values).join(",")})` : key;

/** Contexto de render fijo (Casa Teresita, COP, Bogotá, 15 dic 2026) con los textos del catálogo. */
export function testContext(over: Partial<RenderContext> = {}, messages: typeof es = es, locale: "es" | "en" | "pt" = "es"): RenderContext {
  const t = createTranslator({ locale, messages, namespace: "accountingExport" });
  const name = over.restaurantName ?? "Casa Teresita";
  return {
    restaurantName: name,
    taxId: "900.373.076-4",
    currency: "COP",
    locale,
    timeZone: "America/Bogota",
    generatedAt: new Date("2026-12-15T17:30:00Z"),
    labels: {
      taxIdLabel: t("taxId_CO"),
      period: t("period"),
      filters: t("filters"),
      generated: t("generated"),
      noRows: t("noRows"),
      page: (page, total) => t("page", { page, total }),
      continued: (title) => t("continued", { title }),
      moreColumns: (title) => t("moreColumns", { title }),
      omittedColumns: (columns) => t("omittedColumns", { columns }),
      footer: t("footer", { name }),
      emptyDash: t("emptyDash"),
    },
    ...over,
  };
}
