// La celda «mesa / canal» del CSV del cierre del día.
//
// Antes se resolvía dentro de la ruta con `counterMode ? "Mostrador" :
// table.number`, y eso escribía el número NEGATIVO de las filas ocultas:
// «-1» en un pedido de recogida, «-100» en una factura manual y «-1000» en
// un tiquete del POS de caja. Ahora cada fila oculta se escribe con el
// nombre de quien la pidió (o el código corto si nadie lo dio).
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

export function closeOfDayPlaceCell(order: CloseOfDayPlaceSource): string {
  const place = orderPlace({
    tableNumber: order.table.number,
    tableKind: order.table.kind,
    orderType: order.orderType,
    customerName: order.customerName,
    pickupName: order.pickupName,
    shortCode: order.shortCode,
  });
  switch (place.kind) {
    case "table":
      // La mesa 0 es el mostrador de un comercio `counter`: no es un número
      // que el dueño reconozca en una planilla.
      return place.number === 0 ? "Mostrador" : String(place.number);
    case "pickup":
      return `Recogida · ${place.call.name}`;
    case "manual":
      return `Factura manual · ${place.call.name}`;
    case "counter":
      return `Caja · ${place.call.name}`;
  }
}
