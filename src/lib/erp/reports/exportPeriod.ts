// Texto del período de un reporte para la cabecera de sus archivos (Excel y
// PDF): el mismo «Del 1 nov. 2026 al 30 nov. 2026» de la pantalla, con el
// ejercicio delante si se pidió por año.
import type { Locale } from "@/i18n/config";
import { fmtIsoDate } from "@/app/operator/reportes/_components/fmt";
import type { Tr } from "./exportDocs";

export function reportPeriodText(
  t: Tr,
  locale: Locale,
  period: { desde: string; hasta: string; year?: number | null },
): string {
  const range = t("periodLabel", { from: fmtIsoDate(period.desde, locale), to: fmtIsoDate(period.hasta, locale) });
  return period.year != null ? `${t("isYearLabel", { year: period.year })} · ${range}` : range;
}
