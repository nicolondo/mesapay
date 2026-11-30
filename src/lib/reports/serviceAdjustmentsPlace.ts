// Dónde ocurrió un ajuste de servicio (una cortesía, un plato cancelado).
//
// El informe y su CSV escribían `tableNumber` crudo, así que una factura
// manual salía como «Mesa -100» y una venta de caja saldría «Mesa -1000».
// Misma regla que el resto: número negativo ⇒ no es una mesa.
//
// El CSV lo lee un contador, igual que el del cierre del día, así que las
// filas FÍSICAS (número ≥ 0) conservan exactamente el texto de antes.
import { orderPlace } from "@/lib/orders/orderPlace";
import type { ServiceReportRow } from "./serviceAdjustments";

type Tr = (key: string, values?: Record<string, string | number>) => string;

/**
 * El rótulo del lugar, ya traducido. `tPlace` es el traductor del
 * namespace `orderPlace`; `tReport`, el del informe (que tiene sus
 * propias claves «Mesa {number}» y «Sin mesa» de siempre).
 */
export function serviceAdjustmentPlace(
  row: Pick<
    ServiceReportRow,
    "tableNumber" | "tableKind" | "orderType" | "pickupName" | "customerName" | "shortCode"
  >,
  tReport: Tr,
  tPlace: Tr,
): string {
  if (row.tableNumber === null) return tReport("noTable");
  // Fila física: el texto de siempre, sin tocar.
  if (row.tableNumber >= 0) return tReport("tableNumber", { number: row.tableNumber });
  const place = orderPlace({
    tableNumber: row.tableNumber,
    tableKind: row.tableKind,
    orderType: row.orderType,
    customerName: row.customerName,
    pickupName: row.pickupName,
    shortCode: row.shortCode ?? "",
  });
  if (place.kind === "table") return tReport("tableNumber", { number: place.number });
  const key = place.kind === "pickup" ? "pickup" : place.kind === "manual" ? "manual" : "counter";
  return tPlace(key, { name: place.call.name });
}
