// A QUIÉN pertenece una cuenta y CÓMO se la nombra en voz alta.
//
// Una `Order` siempre cuelga de una `Table`, pero no toda fila `Table` es
// una mesa del salón: hay filas ocultas con número NEGATIVO para la
// recogida (-1), las facturas manuales (desde -100) y los tiquetes del POS
// de mostrador (desde -1000). Antes cada pantalla resolvía por su cuenta a
// qué se refería la cuenta, y varias caían en el mismo renglón:
//
//     `Mesa ${order.table.number}`   →   «Mesa -100», «Mesa -1000»
//
// La regla, una sola para todas: **número de mesa negativo ⇒ no es una
// mesa**; se muestra el nombre de quien lo pidió y, si nadie lo escribió,
// el código corto de la cuenta.
//
// Módulo PURO a propósito (sólo depende de `orderCode`, que tampoco toca
// Node ni React): lo importan el tablero de cocina, el de barra, el de
// entrega, los dos caminos de impresión de la comanda, la precuenta, el
// cierre de turno y el CSV del cierre del día — servidor y cliente.
import { displayOrderCode } from "@/lib/orderCode";
import { normalizeCustomerName } from "./customerName";

/** Lo mínimo que hay que saber de la cuenta para ubicarla y nombrarla. */
export type OrderPlaceInput = {
  /** `Table.number`. Negativo = fila oculta, no una mesa del salón. */
  tableNumber: number;
  /** `Table.kind`. Opcional: sin él mandan el número y el `orderType`. */
  tableKind?: string | null;
  /** `Order.orderType`. "pickup" gana sobre cualquier mesa. */
  orderType?: string | null;
  /** `Order.customerName` — el nombre que captura la caja. */
  customerName?: string | null;
  /** `Order.pickupName` — el nombre de quien pidió para recoger. */
  pickupName?: string | null;
  /** `Order.shortCode` — el respaldo cuando no hay ningún nombre. */
  shortCode: string;
};

/**
 * Con qué se llama a esta cuenta.
 *
 * `named: false` significa que nadie escribió un nombre y `name` es el
 * código corto: las pantallas lo pintan apagado («#B3K9» en gris) para que
 * se note la diferencia con un nombre de verdad.
 */
export type OrderCallName = { name: string; named: boolean };

export type OrderPlace =
  /** Una mesa física del salón (incluido el mostrador, número 0). */
  | { kind: "table"; number: number }
  /** Pedido anticipado para recoger. */
  | { kind: "pickup"; call: OrderCallName }
  /** Venta del POS de caja. */
  | { kind: "counter"; call: OrderCallName }
  /** Factura manual: un documento, no un pedido de nadie. */
  | { kind: "manual"; call: OrderCallName };

/**
 * Lo que se muestra cuando no hay NI nombre NI código: una cuenta con el
 * `shortCode` corrupto o vacío. No debería pasar, pero la promesa de que
 * `name` nunca va vacío es la que sostiene los titulares de las tarjetas
 * y la línea gigante de la comanda: un hueco en blanco ahí es peor que
 * una rayita.
 */
export const UNNAMED_ORDER_FALLBACK = "—";

/**
 * El nombre con el que se llama al cliente, con su respaldo.
 *
 * Orden: el nombre que capturó la caja, el de la recogida, y si no hay
 * ninguno, el código corto de la cuenta. NUNCA devuelve cadena vacía.
 * Los dos nombres pasan por el contrato de `customerName.ts` (espacios
 * colapsados, tope de largo), también al LEER: una fila escrita antes del
 * tope no puede romper una tarjeta.
 */
export function orderCallName(input: OrderPlaceInput): OrderCallName {
  // `customerName` pasa por el contrato (lo escribe la caja y es nuevo).
  // `pickupName` NO: lleva años en producción y las pantallas lo pintan
  // tal cual. Normalizarlo cambiaría el texto visible de una recogida
  // con espacios repetidos sin arreglar nada — la paridad manda. Lo
  // único que se mira es si trae algo: en blanco cuenta como sin nombre.
  const name =
    normalizeCustomerName(input.customerName) ??
    (input.pickupName?.trim() ? input.pickupName : null);
  if (name) return { name, named: true };
  const code = displayOrderCode(input.shortCode).trim();
  return { name: code || UNNAMED_ORDER_FALLBACK, named: false };
}

/**
 * Dónde vive la cuenta. El orden de las reglas importa:
 *
 *   1. Un pedido de recogida es de recogida aunque su fila sea otra.
 *   2. El `kind` de la fila manda sobre el número.
 *   3. Sin `kind` (vistas que sólo cargaron el número), un número negativo
 *      cae a `counter`: es la lectura segura — jamás «Mesa -1000».
 */
export function orderPlace(input: OrderPlaceInput): OrderPlace {
  const call = orderCallName(input);
  if (input.orderType === "pickup" || input.tableKind === "pickup") {
    return { kind: "pickup", call };
  }
  if (input.tableKind === "manual") return { kind: "manual", call };
  if (input.tableKind === "pos") return { kind: "counter", call };
  if (input.tableNumber < 0) return { kind: "counter", call };
  return { kind: "table", number: input.tableNumber };
}

/**
 * ¿Esta cuenta se agrupa sola? Las mesas del salón juntan sus rondas en una
 * tarjeta («todo lo de la mesa 3»); recogida, caja y facturas manuales van
 * una por cuenta — si no, la fila oculta compartida las amontonaría todas
 * bajo el mismo rótulo.
 */
export function groupsPerOrder(place: OrderPlace): boolean {
  return place.kind !== "table";
}

/**
 * Claves del namespace `orderPlace` para rotular un lugar, con sus
 * valores. UNA sola lista para TODAS las superficies que nombran una
 * cuenta —cocina, barra, entrega, Órdenes, Pagos, Clientes, el Resumen,
 * el cierre de turno, Contabilidad— para que digan lo mismo y para que
 * ninguna vuelva a interpolar un número de mesa a mano.
 *
 * `table` es el único caso que a veces quiere otro texto (el tablero de
 * cocina le suma la ronda, el datáfono no): esas pantallas siguen con su
 * clave propia y usan ésta sólo para los lugares ocultos.
 */
export function orderPlaceLabel(
  place: OrderPlace,
  opts: { label?: string | null } = {},
): { key: string; values?: Record<string, string | number> } {
  switch (place.kind) {
    case "table":
      return opts.label
        ? { key: "tableWithLabel", values: { number: place.number, label: opts.label } }
        : { key: "table", values: { number: place.number } };
    case "pickup":
      return { key: "pickup", values: { name: place.call.name } };
    case "counter":
      return { key: "counter", values: { name: place.call.name } };
    case "manual":
      return { key: "manual", values: { name: place.call.name } };
  }
}
