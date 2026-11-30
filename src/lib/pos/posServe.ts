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

/** Lo mínimo de un plato para saber si su ronda está cobrada. */
export type ServableItem = {
  round: { status: string } | null;
  order: { table: { kind: string } };
};

/**
 * La misma regla para una ACCIÓN de entrega. La lectura y la escritura
 * tienen que coincidir: esconder el plato del Salón no basta si el
 * endpoint que lo marca entregado lo acepta igual.
 */
export function isUnpaidPosItem(item: ServableItem): boolean {
  return item.order.table.kind === "pos" && item.round?.status === "open";
}
