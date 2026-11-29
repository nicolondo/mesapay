// Llamadas al mesero PRE-ORDEN (el cliente escaneó el QR y todavía no
// pidió): qué filas entran al Salón y cómo se rotulan.
//
// El endpoint que las persiste
// (`/api/tenant/[slug]/tables/[qrToken]/call-waiter`) acepta CUALQUIER
// fila por su `qrToken`, sin mirar `kind` ni número. Así que una
// recogida (−1) o una factura manual (−100) pueden tener una llamada
// pendiente, y el Salón las mostraba. Se conservan: dejarlas fuera le
// escondería al operador un aviso que ya existe.
//
// Lo único que se excluye es el tiquete del POS de caja: ahí no hay
// nadie esperando a quien llamar, su QR no se imprime, y mantenerlo
// fuera impide además que una fila `pos` viaje a una pantalla que no la
// espera (ver src/lib/pos/posTableKind.ts).
import type { Prisma } from "@prisma/client";

/** Las filas cuyas llamadas pre-orden se muestran en el Salón. */
export const waiterCallTablesWhere = {
  kind: { not: "pos" },
} as const satisfies Prisma.TableWhereInput;

/**
 * El `where` COMPLETO de las llamadas pre-orden del Salón, con el
 * alcance del mesero ya compuesto.
 *
 * Se compone con `AND` y NO con spreads a propósito: el scope del mesero
 * también trae un `kind` (`{ not: "manual" }` cuando se le ocultan las
 * facturas manuales), y dos spreads sobre la misma clave se pisan — el
 * último gana. Con spreads, a un mesero se le colaba la fila `pos` justo
 * porque su `kind` sobrescribía al nuestro. Con `AND` se cumplen los dos.
 */
export function waiterCallTablesQuery(
  restaurantId: string,
  /** `meseroTableWhere(scope)`; undefined para un operador. */
  tableWhere?: Prisma.TableWhereInput,
): Prisma.TableWhereInput {
  return {
    restaurantId,
    waiterCalledAt: { not: null },
    // Prisma no compara columna contra columna: el filtro fino
    // (`ack < called`) se hace después en JS.
    waiterAckedAt: null,
    AND: [waiterCallTablesWhere, tableWhere ?? {}],
  };
}

type Tr = (key: string, values?: Record<string, string | number>) => string;

/**
 * El rótulo de una llamada pre-orden. No hay orden detrás, así que no
 * hay nombre de nadie: lo que se nombra es el LUGAR.
 *
 *   · Mesa del salón → su etiqueta, o «Mesa 7». Igual que siempre.
 *   · Recogida       → «Recogida», en vez de «Mesa -1».
 *   · Factura manual → «Factura manual», en vez de «Mesa -100».
 */
export function waiterCallLabel(
  table: { number: number; label: string | null; kind: string },
  /** Traductor del namespace de la pantalla (clave `tableLabel`). */
  tTable: Tr,
  /** Traductor del namespace `orderPlace`. */
  tPlace: Tr,
): string {
  if (table.kind === "pickup") return tPlace("pickupPlace");
  if (table.kind === "manual") return tPlace("manualPlace");
  return table.label ?? tTable("tableLabel", { number: table.number });
}
