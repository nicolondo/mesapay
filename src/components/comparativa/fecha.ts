import type { Locale } from "@/i18n/config";
import { formatDate } from "@/lib/format";

/**
 * Fecha de sólo día. Se fija a mediodía UTC y se formatea en UTC para que
 * «2026-12-08» no se corra un día al pasar por la zona de Bogotá.
 */
export function fecha(iso: string, locale: Locale): string {
  return formatDate(`${iso}T12:00:00Z`, {
    locale,
    timeZone: "UTC",
    dateStyle: "long",
    timeStyle: undefined,
  });
}
