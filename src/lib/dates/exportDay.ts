// Día (`YYYY-MM-DD`) que ve el usuario para cada clase de fecha. Lo usan la
// pantalla y la exportación a Excel/PDF, así un registro nunca sale con un
// día distinto en el archivo que en la pantalla.
//
//  · INSTANTE (un cobro, una recepción, la creación de algo): el día civil
//    en Bogotá, como lo muestra `formatDate` (zona por defecto). Una venta a
//    las 10:30 p. m. del 30 es del 30, aunque en UTC ya sea el 1.
//  · FECHA de calendario (la fecha de un gasto, un vencimiento, el día de un
//    asiento): el DATE vive a medianoche UTC —o a mediodía si lo eligió el
//    operador—, así que su día es el de UTC (`calendarDayOf` del motor, el
//    mismo con que filtran los meses). Pasarla a Bogotá le restaría un día.
import { bogotaBusinessDateIso } from "@/lib/bogota";
import { isoDateUtc } from "@/lib/erp/reports/period";

/** Día civil en Bogotá de un instante. */
export function instantDay(at: Date | string): string {
  return bogotaBusinessDateIso(at instanceof Date ? at : new Date(at), 0);
}

/** Día de un campo fecha de calendario: el de UTC (= `calendarDayOf`). */
export function calendarDay(at: Date | string): string {
  return isoDateUtc(at instanceof Date ? at : new Date(at));
}

/**
 * Documentos de los auxiliares de impuestos cuya fecha es un INSTANTE
 * (factura y pedido: el cobro; compra: la recepción). El resto —asientos,
 * notas crédito por su fecha fiscal, gastos— es un día.
 */
const INSTANT_DOC_KINDS = new Set(["invoice", "order", "purchase"]);

export function isInstantDocKind(docKind: string | null | undefined): boolean {
  return docKind != null && INSTANT_DOC_KINDS.has(docKind);
}

/** Día de una fila de los auxiliares de impuestos, con la regla de la pantalla. */
export function taxRowDay(dateIso: string | null | undefined, docKind?: string | null): string | null {
  if (!dateIso) return null;
  if (isInstantDocKind(docKind) && dateIso.length > 10) return instantDay(dateIso);
  return dateIso.slice(0, 10);
}
