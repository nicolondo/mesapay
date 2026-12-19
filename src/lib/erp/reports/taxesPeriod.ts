/**
 * Rango del PERÍODO DE IMPUESTOS (lógica pura, sin DB).
 *
 * «Impuestos del período» debe ubicar cada documento en el MISMO día y mes
 * en que lo asienta el motor contable (`posting.ts`), así el reporte cuadra
 * con el libro (IVA, impoconsumo, retenciones) y con los Libros de ventas y
 * compras. Un período `desde..hasta` son los DÍAS DE NEGOCIO `desde..hasta`
 * (decisión del motor del 2026-11-02): con hora de corte 5, «del 1 al 30 de
 * noviembre» va del 1-nov 05:00 al 1-dic 05:00 en hora de Bogotá. La cena
 * de las 23:30 del 30 y el último cobro de la 01:00 del 1-dic caen en
 * noviembre; antes el corte era la medianoche UTC (19:00 de Bogotá).
 *
 * Qué rango usa cada documento — el mismo campo y criterio que el motor:
 *
 *  · `business` (instantes, por día de negocio): ventas por el COBRO
 *    (`Order.paidAt`), compras por la RECEPCIÓN (`receivedAt`), reembolsos
 *    de la pasarela (`createdAt`), anulaciones de notas crédito de
 *    proveedores (`voidedAt`). También las facturas emitidas antes de
 *    cobrar (informativas) por su emisión.
 *  · `calendar` (campos FECHA y asientos): gastos (`Expense.date`) y notas
 *    crédito de proveedores (`date`), que el operador elige como día y el
 *    motor asienta por día calendario; y las líneas del libro, cuyos
 *    asientos diarios se fechan a las 05:00Z de su día de negocio y los
 *    mensuales al último instante UTC del mes (`businessDays.ts`).
 *  · `fiscal` (día civil de Colombia, sin hora de corte): las notas crédito
 *    electrónicas aún no aceptadas por la DIAN, por su creación. Las
 *    aceptadas se filtran por su FECHA FISCAL (`creditNoteFiscalDate`, el
 *    día colombiano de su `issuedAt`) con `desde`/`hasta` tal cual, como el
 *    motor (bloque 8): no pasan por estos rangos.
 *
 * Todos los rangos son `[from, to)`: `from` incluido, `to` excluido.
 */
import type { Locale } from "@/i18n/config";
import { bogotaDayRange } from "@/lib/bogota";
import { formatDate } from "@/lib/format";
import { periodToUtcRange, type ReportPeriod } from "./period";

export type UtcRange = { from: Date; to: Date };

export type TaxPeriodRanges = {
  /** Días de negocio `desde..hasta` (Bogotá + hora de corte del comercio). */
  business: UtcRange;
  /** Días calendario UTC `desde..hasta` (campos FECHA y asientos del libro). */
  calendar: UtcRange;
  /** Días civiles de Bogotá `desde..hasta` (medianoche a medianoche). */
  fiscal: UtcRange;
};

/** Hora de corte válida (0–23); cualquier otra cosa = medianoche. */
function normalizeCutoff(cutoffHour: number | null | undefined): number {
  return Number.isInteger(cutoffHour) && cutoffHour! >= 0 && cutoffHour! <= 23 ? cutoffHour! : 0;
}

/** Rango `[from, to)` de los días de negocio `desde..hasta` con la hora de corte. */
export function businessPeriodRange(period: ReportPeriod, cutoffHour: number | null | undefined): UtcRange {
  const cutoff = normalizeCutoff(cutoffHour);
  return {
    from: bogotaDayRange(period.desde, cutoff).start,
    to: bogotaDayRange(period.hasta, cutoff).end,
  };
}

/** Los tres rangos del período de impuestos (ver arriba qué usa cada documento). */
export function taxPeriodRanges(period: ReportPeriod, cutoffHour: number | null | undefined): TaxPeriodRanges {
  return {
    business: businessPeriodRange(period, cutoffHour),
    calendar: periodToUtcRange(period),
    fiscal: businessPeriodRange(period, 0),
  };
}

/**
 * Hora en que empieza el día de negocio, para la nota del reporte («5:00
 * a. m.»). null con corte 0: el día es el de siempre y no hace falta nota.
 */
export function businessDayStartLabel(cutoffHour: number | null | undefined, locale: Locale): string | null {
  const cutoff = normalizeCutoff(cutoffHour);
  if (cutoff === 0) return null;
  return formatDate(bogotaDayRange("2026-01-01", cutoff).start, { locale, dateStyle: undefined, timeStyle: "short" });
}
