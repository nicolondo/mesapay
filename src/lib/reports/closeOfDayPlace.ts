// La celda «mesa / canal» del CSV del cierre del día.
//
// Antes se resolvía dentro de la ruta así:
//
//     counterMode ? "Mostrador" : order.table.number
//
// y eso escribía el número NEGATIVO de las filas ocultas en un comercio de
// mesas: «-1» en un pedido de recogida, «-100» en una factura manual y
// «-1000» en un tiquete del POS de caja.
//
// Este CSV lo leen contadores, así que el arreglo es QUIRÚRGICO: para una
// fila FÍSICA (número ≥ 0, el mostrador incluido) la celda sigue siendo
// exactamente la de antes, con su dependencia del modo de servicio. Sólo
// cambian las filas de número negativo, que pasan a nombrarse por quien
// pidió. Ojo con el modo de servicio: el admin lo puede cambiar sin borrar
// las mesas, así que un comercio puede tener pagos de la mesa 7 y estar en
// `counter`; esa celda tiene que seguir diciendo «Mostrador» como decía.
//
// ── Por qué el texto va en español fijo ───────────────────────────────
// Este CSV es MONOLINGÜE a propósito, y lo era antes de este archivo: sus
// cabeceras («fecha», «hora», «pedido», «mesa», «metodo») y los nombres de
// los medios de pago («Efectivo», «Datáfono» — ver METHOD_LABEL en la
// ruta) ya salían en español para cualquier operador. Es un archivo que
// se le pasa al contador, no una pantalla. Traducir sólo esta columna
// dejaría una planilla mitad en inglés y mitad en español, que es peor.
// Si algún día se traduce el CSV, se traduce entero y de una vez.
//
// Vive aparte de la ruta porque un `route.ts` de Next sólo puede exportar
// sus handlers: así esta decisión se puede testear sola.
import { orderPlace } from "@/lib/orders/orderPlace";

export type CloseOfDayPlaceSource = {
  shortCode: string;
  orderType: string;
  pickupName: string | null;
  customerName: string | null;
  table: { number: number; kind: string };
};

export function closeOfDayPlaceCell(
  order: CloseOfDayPlaceSource,
  /** `Restaurant.serviceMode === "counter"`, igual que antes. */
  counterMode: boolean,
): string {
  // Fila física: la celda de siempre, sin tocar. La comparación es por
  // NÚMERO y no por `kind` a propósito — es el mismo criterio con el que
  // la escribía el código anterior.
  if (order.table.number >= 0) {
    return counterMode ? "Mostrador" : String(order.table.number);
  }
  const place = orderPlace({
    tableNumber: order.table.number,
    tableKind: order.table.kind,
    orderType: order.orderType,
    customerName: order.customerName,
    pickupName: order.pickupName,
    shortCode: order.shortCode,
  });
  switch (place.kind) {
    case "pickup":
      return `Recogida · ${place.call.name}`;
    case "manual":
      return `Factura manual · ${place.call.name}`;
    case "counter":
      return `Caja · ${place.call.name}`;
    // Inalcanzable: `orderPlace` sólo devuelve `table` con número ≥ 0, que
    // ya salió arriba. Queda por exhaustividad del switch.
    case "table":
      return String(place.number);
  }
}
