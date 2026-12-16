// Día (`YYYY-MM-DD`) con que se exporta una fecha a Excel/PDF: el MISMO que
// muestra la pantalla de ese campo. La regla sale de cómo se ESCRIBE cada
// fecha, no de su tipo en el esquema:
//
//  · Mediodía de Bogotá (17:00Z): lo que guarda una fecha elegida por el
//    operador (`dateInputToIso` del formulario de gastos y de compras,
//    `noonBogota` de notas crédito de proveedores, los gastos recurrentes).
//  · Instante real: cobros (`Order.paidAt`), recepciones (`receivedAt`),
//    pagos sin fecha elegida, el vencimiento por defecto de una compra
//    (recepción + días de crédito), la creación de una nota crédito.
//  · Asientos del motor: 05:00Z (día de negocio), último instante UTC del mes
//    o del año, 12:00Z (manuales, reversas, declaraciones).
//  · Medianoche UTC EXACTA: sólo lo que viene de un texto «AAAA-MM-DD» sin
//    hora — la importación del extracto bancario (`bankStatement.validDate`)
//    y la fecha de compra de un activo (`activos.parsePurchaseDate`); y los
//    asientos de banco que heredan la fecha de su movimiento.
//
// Regla única: medianoche UTC exacta = día de calendario (su día UTC);
// cualquier otro valor = su día civil en Bogotá (lo que pinta `formatDate`).
// Para todos los valores de arriba, esta regla da el mismo día que el
// formateador de su pantalla (Bogotá en Gastos y Libros; UTC en Diario,
// Comprobantes, Bancos y Activos: con esos valores coinciden). Las pruebas lo
// comprueban campo por campo con los valores que producen los escritores.
import { bogotaBusinessDateIso, fmtBogotaDateTime } from "@/lib/bogota";
import { isoDateUtc } from "@/lib/erp/reports/period";

const DAY_MS = 86_400_000;

/** ¿Medianoche UTC exacta? (un día de calendario guardado desde «AAAA-MM-DD»). */
export function isUtcMidnight(at: Date): boolean {
  return at.getTime() % DAY_MS === 0;
}

/** Día que se muestra de una fecha guardada (ver la regla arriba). */
export function displayDay(at: Date | string): string {
  const d = at instanceof Date ? at : new Date(at);
  return isUtcMidnight(d) ? isoDateUtc(d) : bogotaBusinessDateIso(d, 0);
}

/**
 * Documentos de los auxiliares de impuestos que la pantalla
 * (`AuxiliariesPanel`) muestra con fecha y hora de Bogotá: factura y pedido
 * (el cobro) y compra (la recepción). El resto los muestra con el día UTC de
 * su `dateIso` (`fmtIsoDate`), y la exportación hace lo mismo.
 */
const INSTANT_DOC_KINDS = new Set(["invoice", "order", "purchase"]);

export function isInstantDocKind(docKind: string | null | undefined): boolean {
  return docKind != null && INSTANT_DOC_KINDS.has(docKind);
}

/**
 * Día de una fila de los auxiliares de impuestos: el que pinta su pantalla.
 * Factura, pedido y compra son instantes REALES: siempre su día civil de
 * Bogotá (como `formatDate` en `AuxiliariesPanel`), sin la regla de la
 * medianoche UTC de `displayDay` — un cobro justo a las 00:00:00.000Z son
 * las 19:00 del día anterior en Bogotá, no un día de calendario.
 */
export function taxRowDay(dateIso: string | null | undefined, docKind?: string | null): string | null {
  if (!dateIso) return null;
  if (isInstantDocKind(docKind) && dateIso.length > 10) return bogotaBusinessDateIso(new Date(dateIso), 0);
  return dateIso.slice(0, 10);
}

/**
 * Hora (`HH:mm`, Bogotá) de una fila de los auxiliares de impuestos en
 * Excel/PDF, como la pantalla: sólo factura, pedido y compra (instantes);
 * null en lo demás. La fecha sigue en su columna (`taxRowDay`, una fecha de
 * verdad en el Excel). Con hora de corte, una venta de la madrugada del 1.º
 * pertenece al día de negocio anterior: la hora real explica por qué la
 * fila está en ese período.
 */
export function taxRowTime(dateIso: string | null | undefined, docKind?: string | null): string | null {
  if (!dateIso || !isInstantDocKind(docKind) || dateIso.length <= 10) return null;
  return fmtBogotaDateTime(new Date(dateIso)).time;
}
