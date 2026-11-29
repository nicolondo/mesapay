// A QUIÉN va la comanda, para los DOS caminos de impresión: el agente
// ESC/POS (`enqueue.buildThermalTicket`) y la pestaña del navegador
// (`/operator/print/[station]`). Los dos tienen que decir exactamente lo
// mismo, así que la decisión vive acá una sola vez y cada uno la traduce
// con su propio `t`.
//
// La línea de destino es la GIGANTE del papel (doble alto y ancho), que en
// 58 mm da para muy poco: por eso en una venta de caja va el NOMBRE SOLO
// —que es lo que el barista grita— y la palabra «CAJA» baja a la línea de
// metadatos, junto al código y la hora.
import { orderPlace } from "@/lib/orders/orderPlace";

export type TicketDestination =
  | { kind: "table"; number: number }
  | { kind: "pickup"; name: string }
  /** Venta del POS de mostrador: el nombre del cliente o el código corto. */
  | { kind: "counter"; name: string };

export type TicketDestinationOrder = {
  shortCode: string;
  orderType: string;
  tableNumber: number;
  tableKind?: string | null;
  pickupName?: string | null;
  customerName?: string | null;
};

export function ticketDestinationOf(order: TicketDestinationOrder): TicketDestination {
  const place = orderPlace({
    tableNumber: order.tableNumber,
    tableKind: order.tableKind,
    orderType: order.orderType,
    customerName: order.customerName,
    pickupName: order.pickupName,
    shortCode: order.shortCode,
  });
  switch (place.kind) {
    case "table":
      return { kind: "table", number: place.number };
    case "pickup":
      return { kind: "pickup", name: place.call.name };
    // Una factura manual no manda nada a cocina (sus platos nacen
    // servidos), pero si alguna vez llegara acá tampoco diría "Mesa -100".
    case "manual":
    case "counter":
      return { kind: "counter", name: place.call.name };
  }
}
