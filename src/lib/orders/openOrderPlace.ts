// Cómo se nombra una cuenta abierta en la lista que frena el cierre de
// turno (`/operator/reports`, ShiftPanel).
//
// La API venía devolviendo UNA CADENA ya armada (`Mesa 7`, `Para llevar`),
// con dos problemas: el texto va en español desde el servidor, y una fila
// oculta imprimía su número negativo («Mesa -100» en una factura manual,
// «Mesa -1000» en un tiquete de caja).
//
// Se corrige sin romper el blue/green: la respuesta sigue llevando
// `tableLabel` tal cual para la versión anterior del panel, y SUMA un
// `place` estructurado que la versión nueva traduce con next-intl. Cuando
// las dos colores estén al día, `tableLabel` se puede retirar.
import { orderPlace, orderPlaceLabel } from "./orderPlace";

/** Lo que la lista de cuentas abiertas necesita saber de la cuenta. */
export type OpenOrderPlaceSource = {
  shortCode: string;
  orderType: string;
  pickupName: string | null;
  customerName: string | null;
  table: { number: number; label: string | null; kind: string } | null;
};

/** Descriptor traducible: la pantalla elige la clave y pone el valor. */
export type OpenOrderPlace =
  | { kind: "table"; number: number; label: string | null }
  | { kind: "pickup"; name: string }
  | { kind: "counter"; name: string }
  | { kind: "manual"; name: string }
  /** Sin fila: una cuenta vieja sin mesa. */
  | { kind: "takeaway" };

export function openOrderPlace(order: OpenOrderPlaceSource): OpenOrderPlace {
  if (!order.table) return { kind: "takeaway" };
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
      return { kind: "table", number: place.number, label: order.table.label };
    case "pickup":
      return { kind: "pickup", name: place.call.name };
    case "counter":
      return { kind: "counter", name: place.call.name };
    case "manual":
      return { kind: "manual", name: place.call.name };
  }
}

/**
 * Qué clave del namespace `orderPlace` rotula una cuenta abierta.
 *
 * Delega en `orderPlaceLabel` —la lista única que usan todas las
 * superficies— y sólo añade el caso que es propio de esta lista: una
 * cuenta sin mesa.
 *
 * La comparten las DOS superficies que pintan la lista de cuentas
 * abiertas: el panel de cierre la rende en el servidor en la primera
 * carga y la vuelve a pedir a la API cada 30 s. Si cada una armara el
 * texto por su cuenta, el rótulo cambiaría solo al primer sondeo.
 */
export function openOrderPlaceLabel(place: OpenOrderPlace): {
  key: string;
  values?: Record<string, string | number>;
} {
  if (place.kind === "takeaway") return { key: "takeaway" };
  if (place.kind === "table") {
    return orderPlaceLabel({ kind: "table", number: place.number }, { label: place.label });
  }
  const call = { name: place.name, named: true };
  return orderPlaceLabel(
    place.kind === "pickup"
      ? { kind: "pickup", call }
      : place.kind === "counter"
        ? { kind: "counter", call }
        : { kind: "manual", call },
  );
}

/**
 * El `tableLabel` de siempre, para que la versión anterior del panel (otro
 * color del deploy) siga mostrando algo correcto. Única diferencia con lo
 * de antes: una fila oculta ya no imprime su número negativo.
 */
export function openOrderLegacyLabel(order: OpenOrderPlaceSource): string {
  const place = openOrderPlace(order);
  switch (place.kind) {
    case "takeaway":
      return "Para llevar";
    case "table":
      return place.label ?? `Mesa ${place.number}`;
    case "pickup":
      return `Recogida · ${place.name}`;
    case "manual":
      return `Factura manual · ${place.name}`;
    case "counter":
      return `Caja · ${place.name}`;
  }
}
