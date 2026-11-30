// El rótulo del lugar en el DETALLE DEL TURNO CERRADO (`buildShiftReport`).
//
// Es un informe que el dueño compara contra turnos anteriores, así que la
// fila FÍSICA tiene que decir exactamente lo de siempre: «Mesa 7» y
// «Mesa 7 · Terraza». Sólo cambian las filas ocultas, que escribían su
// número negativo.
//
// El texto va en español fijo, como el resto de este informe.
import { openOrderLegacyLabel } from "@/lib/orders/openOrderPlace";

export type ShiftPaymentPlaceSource = {
  shortCode: string;
  orderType: string;
  pickupName: string | null;
  customerName: string | null;
  table: { number: number; label: string | null; kind: string } | null;
};

export function shiftPaymentPlace(order: ShiftPaymentPlaceSource): string | null {
  const table = order.table;
  if (!table) return null;
  // Fila física (el mostrador, número 0, incluido): el renglón de antes,
  // palabra por palabra.
  if (table.number >= 0) {
    return `Mesa ${table.number}${table.label ? ` · ${table.label}` : ""}`;
  }
  return openOrderLegacyLabel(order);
}
