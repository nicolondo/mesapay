// Respuesta HTTP de una exportación (Excel o PDF) de contabilidad.
//
// La ruta que llama ya comprobó el acceso (`getErpContext` con su módulo) y
// armó el documento SOLO con datos de `ctx.restaurantId`; aquí se completa
// la cabecera del archivo con el comercio de la sesión (nombre y NIT), la
// moneda de su país y el idioma del operador, se aplican los límites de
// tamaño y se devuelve la descarga con un nombre de archivo saneado.
import { NextResponse } from "next/server";
import { getLocale, getTranslations } from "next-intl/server";
import { db } from "@/lib/db";
import { getCurrencyForCountry } from "@/lib/billing/countries";
import { defaultLocale, isLocale } from "@/i18n/config";
import { renderPdf } from "./pdf";
import { renderXlsx } from "./xlsx";
import type { RenderContext } from "./render";
import { docRowCount, exportFilename, type ExportDoc, type ExportFormat } from "./reportDoc";

/**
 * Límites por archivo (filas de datos de todas las secciones). Un año de
 * libro diario de un restaurante cabe en el Excel; el PDF se corta antes
 * porque son páginas para leer: más allá se pide acotar el período.
 */
export const EXPORT_MAX_ROWS: Record<ExportFormat, number> = { xlsx: 60_000, pdf: 6_000 };

const CONTENT_TYPE: Record<ExportFormat, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
};

const TIME_ZONE = "America/Bogota";

const TAX_ID_KEY: Record<string, string> = { CO: "taxId_CO", MX: "taxId_MX", BR: "taxId_BR" };

/** `format` de la URL: `xlsx`, `pdf`, el retirado `csv`, o null si falta o es otro. */
export function readExportFormat(sp: URLSearchParams): ExportFormat | "csv" | null {
  const raw = (sp.get("format") ?? "").trim().toLowerCase();
  if (raw === "xlsx" || raw === "pdf" || raw === "csv") return raw;
  return null;
}

/**
 * El CSV se retiró de contabilidad (Excel y PDF lo reemplazan). Un enlace
 * guardado recibe un 410 explícito con los formatos vigentes, nunca un 500.
 */
export function csvRemovedResponse(): Response {
  return NextResponse.json({ error: "csv_removed", formats: ["xlsx", "pdf"] }, { status: 410 });
}

/** Comercio de la sesión, moneda de su país, idioma y textos de los archivos. */
export async function loadRenderContext(restaurantId: string, country: string | null): Promise<RenderContext> {
  const [tenant, currency, localeValue, t] = await Promise.all([
    db.restaurant.findUnique({
      where: { id: restaurantId },
      select: { name: true, taxId: true, legalEntity: { select: { taxId: true } } },
    }),
    getCurrencyForCountry(country),
    getLocale(),
    getTranslations("accountingExport"),
  ]);
  const locale = isLocale(localeValue) ? localeValue : defaultLocale;
  const restaurantName = tenant?.name?.trim() || "MESAPAY";
  return {
    restaurantName,
    taxId: tenant?.legalEntity?.taxId?.trim() || tenant?.taxId?.trim() || null,
    currency,
    locale,
    timeZone: TIME_ZONE,
    generatedAt: new Date(),
    labels: {
      // El documento fiscal es del PAÍS del comercio (NIT, RFC, CNPJ), no del idioma.
      taxIdLabel: t(TAX_ID_KEY[(country ?? "").toUpperCase()] ?? "taxId_other"),
      period: t("period"),
      filters: t("filters"),
      generated: t("generated"),
      noRows: t("noRows"),
      page: (page, total) => t("page", { page, total }),
      continued: (title) => t("continued", { title }),
      moreColumns: (title) => t("moreColumns", { title }),
      omittedColumns: (columns) => t("omittedColumns", { columns }),
      footer: t("footer", { name: restaurantName }),
      emptyDash: t("emptyDash"),
    },
  };
}

/** Descarga del documento; 413 si supera el límite del formato. */
/**
 * 413 si `rows` (filas ya armadas, o un conteo previo en la base que es un
 * piso de las filas del archivo) supera el límite del formato; si cabe, null.
 * Contar antes de cargar evita traer a memoria un rango enorme sólo para
 * descubrir que no cabe.
 */
export function tooManyRows(rows: number, format: ExportFormat): Response | null {
  if (rows <= EXPORT_MAX_ROWS[format]) return null;
  return NextResponse.json({ error: "too_large", format, rows, limit: EXPORT_MAX_ROWS[format] }, { status: 413 });
}

/** 413 con el tamaño y el límite si el documento no cabe en el formato; si cabe, null. */
export function tooLargeResponse(doc: ExportDoc, format: ExportFormat): Response | null {
  return tooManyRows(docRowCount(doc), format);
}

/** Descarga del archivo con el nombre saneado (`exportFilename`) y sin caché. */
export function attachmentResponse(body: Uint8Array<ArrayBuffer>, format: ExportFormat, filename: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": CONTENT_TYPE[format],
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function renderExport(doc: ExportDoc, format: ExportFormat, ctx: RenderContext): Promise<Response> {
  const tooLarge = tooLargeResponse(doc, format);
  if (tooLarge) return tooLarge;
  const body = format === "pdf" ? await renderPdf(doc, ctx) : await renderXlsx(doc, ctx);
  return attachmentResponse(new Uint8Array(body), format, exportFilename(doc.fileBase, ctx.restaurantName, format));
}

/** Atajo para las rutas: contexto + documento → respuesta. */
export async function exportResponse(
  doc: ExportDoc,
  format: ExportFormat,
  tenant: { restaurantId: string; country: string | null },
): Promise<Response> {
  return renderExport(doc, format, await loadRenderContext(tenant.restaurantId, tenant.country));
}
