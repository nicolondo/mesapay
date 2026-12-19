// Textos de cabecera compartidos por las rutas de exportación: el período
// en el idioma del operador y el orden aplicado («Ordenar por: … (desc.)»).
import type { Locale } from "@/i18n/config";
import { formatDate } from "@/lib/format";
import type { TableSort } from "@/lib/tableSort";
import type { ExportFilter } from "./reportDoc";

/** «noviembre de 2026» para `YYYY-MM`. */
export function monthText(month: string, locale: Locale): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return formatDate(new Date(Date.UTC(y, m - 1, 1)), { locale, timeZone: "UTC", dateStyle: undefined, timeStyle: undefined, month: "long", year: "numeric" });
}

/** «15 nov 2026» para `YYYY-MM-DD` (fecha civil, sin zona). */
export function dayText(iso: string, locale: Locale): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return formatDate(new Date(Date.UTC(y, m - 1, d)), { locale, timeZone: "UTC", dateStyle: "medium", timeStyle: undefined });
}

/**
 * Filtro de cabecera con el orden de la pantalla. `t` es el namespace
 * `opErp` (claves `tableSortMobileLabel`, `sortDirAsc`, `sortDirDesc`).
 */
export function sortFilter<C extends string>(sort: TableSort<C>, label: (c: C) => string, t: (k: string) => string): ExportFilter[] {
  if (!sort) return [];
  return [{ label: t("tableSortMobileLabel"), value: `${label(sort.column)} (${t(sort.dir === "desc" ? "sortDirDesc" : "sortDirAsc")})` }];
}
