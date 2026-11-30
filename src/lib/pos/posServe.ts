import type { Prisma } from "@prisma/client";

/**
 * UNA RONDA DE CAJA SIN COBRAR NO SE ENTREGA.
 *
 * Un tiquete de caja es PREPAGO: su ronda nace `open` y la suelta el pago
 * (`activateOpenRounds`). Pero sus platos de estación automática
 * —mostrador, o barra sin bartender— nacen `kitchenStatus = "ready"`, y
 * el Salón busca justamente «listo sin entregar» mirando los ÍTEMS. Sin
 * este filtro, el mesero veía en su cola un café que el cliente todavía
 * no pagó y podía entregarlo.
 *
 * Esto sólo mira las rondas de caja: en un comercio de mostrador la
 * ronda prepaga también nace `open`, y ahí el comportamiento queda
 * EXACTAMENTE como estaba (hay test de paridad).
 */
export const UNPAID_POS_ROUND = {
  status: "open",
  order: { table: { kind: "pos" } },
} as const satisfies Prisma.RoundWhereInput;

/**
 * Compone un filtro de rondas dejando fuera las de caja sin cobrar.
 *
 * Se compone con `AND` a propósito: con spread, una condición sobre
 * `status` o sobre `order` de quien llama pisaría la de acá (o al revés)
 * y el filtro desaparecería sin que nada fallara.
 */
export function servableRoundsWhere(
  where: Prisma.RoundWhereInput,
): Prisma.RoundWhereInput {
  return { AND: [where, { NOT: UNPAID_POS_ROUND }] };
}

// La regla para las ACCIONES (cocina, entrega) vive en posPrepaid.ts: la
// lectura esconde el plato y la acción lo rechaza, pero el estado que
// define «sin cobrar» —la ronda en `open`— se escribe una sola vez allí.

/**
 * UN TIQUETE DE CAJA VACÍO NO ES UNA CUENTA ABIERTA.
 *
 * El tiquete nace en la base en cuanto el cajero guarda o cobra, y si la
 * respuesta de esa apertura se pierde puede quedar una cuenta sin una
 * sola línea. Eso no es comida en una mesa ni plata por cobrar: es un
 * residuo, y frenaba el cierre de turno como si fuera una cuenta viva.
 *
 * Vacío = sin líneas vivas y sin ningún cobro. Con comida pedida sigue
 * frenando el cierre exactamente igual que hoy.
 */
export const EMPTY_POS_TICKET = {
  table: { kind: "pos" },
  items: { none: { cancelledAt: null } },
  payments: { none: {} },
} as const satisfies Prisma.OrderWhereInput;

/** Las cuentas que de verdad frenan un cierre: compone con AND. */
export function blockingOrdersWhere(
  where: Prisma.OrderWhereInput,
): Prisma.OrderWhereInput {
  return { AND: [where, { NOT: EMPTY_POS_TICKET }] };
}

/**
 * UN TIQUETE DE CAJA QUE NUNCA TUVO COMIDA NO ES UNA CANCELACIÓN.
 *
 * Cancelar es la única forma de soltar una fila `pos`, así que tanto el
 * descarte del cajero como el recolector de residuos dejan la cuenta en
 * `cancelled`. Eso es un cierre TÉCNICO: contarlo en el indicador de
 * «Canceladas» del día hacía que recoger un vacío pareciera una venta
 * perdida. Un tiquete que sí llegó a tener platos y se canceló cuenta
 * como siempre.
 */
export const TECHNICAL_POS_CANCEL = {
  table: { kind: "pos" },
  items: { none: {} },
} as const satisfies Prisma.OrderWhereInput;

/** Cancelaciones que cuentan como comerciales: compone con AND. */
export function commercialCancelsWhere(
  where: Prisma.OrderWhereInput,
): Prisma.OrderWhereInput {
  return { AND: [where, { NOT: TECHNICAL_POS_CANCEL }] };
}
