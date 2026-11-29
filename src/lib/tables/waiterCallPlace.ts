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
