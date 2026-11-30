import type { Prisma } from "@prisma/client";

/**
 * EL PREPAGO DE LA CAJA, EN UN SOLO SITIO.
 *
 * Un tiquete de caja se cobra ANTES de preparar: su ronda nace `open` y
 * la suelta `activateOpenRounds` cuando entra la plata. Mientras siga
 * `open` no puede avanzar ni en preparación ni en entrega — si no, el
 * local regala comida: basta con que alguien toque «Empezar» o «Servir»
 * para que el plato salga sin haberse pagado.
 *
 * Estaba cubierta sólo la entrega plato por plato. Faltaban el cambio de
 * estado de cocina (que recalcula la ronda y puede sacarla de `open`),
 * la transición de la ronda entera y el «servir toda la orden». Las tres
 * rutas existían en main; lo que es nuevo es el tipo de venta que tienen
 * que respetar.
 *
 * PRIMERO EL `kind` DE LA MESA, que quien llama ya tiene en memoria: una
 * mesa del salón, una recogida o un mostrador clásico salen de acá sin
 * una sola consulta, así que esto no le cuesta nada al flujo de siempre.
 */

/** El código que viaja al cliente. Nunca texto: la pantalla traduce. */
export const POS_ROUND_UNPAID = "pos_round_unpaid";

/** El sello que usan las rutas para abortar su transacción. */
export const POS_ROUND_UNPAID_ERROR = "POS_ROUND_UNPAID";

/** Una ronda sin cobrar es, exactamente, una ronda `open`. */
export function isUnpaidRoundStatus(status: string | null | undefined): boolean {
  return status === "open";
}

/** ¿Esta mesa es un tiquete de caja? Lo único que se mira sin consultar. */
export function isPosTableKind(kind: string | null | undefined): boolean {
  return kind === "pos";
}

/**
 * ¿Esta RONDA concreta está sin cobrar? Para las transiciones que tocan
 * una ronda o un plato. Se llama dentro de la transacción, con la cuenta
 * ya bloqueada, para que el estado que se lee sea el que vale.
 */
export async function posRoundUnpaidInTx(
  tx: Prisma.TransactionClient,
  args: { tableKind: string | null | undefined; roundId: string | null | undefined },
): Promise<boolean> {
  if (!isPosTableKind(args.tableKind) || !args.roundId) return false;
  const round = await tx.round.findUnique({
    where: { id: args.roundId },
    select: { status: true },
  });
  return isUnpaidRoundStatus(round?.status);
}

/**
 * ¿La CUENTA tiene alguna ronda sin cobrar? Para «servir toda la orden»,
 * que escribe el estado del pedido entero.
 */
export async function posOrderUnpaidInTx(
  tx: Prisma.TransactionClient,
  args: { tableKind: string | null | undefined; orderId: string },
): Promise<boolean> {
  if (!isPosTableKind(args.tableKind)) return false;
  const pending = await tx.round.count({
    where: { orderId: args.orderId, status: "open" },
  });
  return pending > 0;
}

/** El código de un traslado que toca una fila de caja. */
export const POS_MOVE_NOT_ALLOWED = "pos_move_not_allowed";

/**
 * UN TIQUETE DE CAJA NO SE TRASLADA. Ni un plato ni la cuenta entera
 * salen de una fila `pos`, y nada entra en una: la condición de prepago
 * cuelga del `kind` de la mesa, así que un traslado la haría desaparecer
 * —o se la pegaría a una cuenta del salón que nadie pagó por adelantado—.
 * Mismo criterio que la factura manual, que ya estaba vetada.
 */
export function posMoveBlocked(
  sourceKind: string | null | undefined,
  targetKind: string | null | undefined,
): boolean {
  return isPosTableKind(sourceKind) || isPosTableKind(targetKind);
}
