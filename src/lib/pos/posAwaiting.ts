// ¿QUÉ ESPERA ESTE TIQUETE DE CAJA?
//
// Un tiquete de mostrador puede tener una solicitud de cobro en curso: el
// datáfono pedido y sin enviar, el efectivo pedido, un intento ya en el
// equipo. Mientras eso vive, el SERVIDOR ya impide tocar la cuenta —la
// solicitud la pone en `paying`, así que la ruta de órdenes rebota las
// líneas nuevas con `order_closed` (orders/route.ts) y el descarte
// rebota con `ticket_not_empty` porque la cuenta tiene un pago
// (canDiscardPosTicket)—. Lo que falta es DECIRLO: sin esto el cajero
// marcaba platos y se los rebotaban sin saber por qué.
//
// Archivo puro (sin DB ni React): se testea sin Prisma.

/**
 * Métodos que se cobran en un equipo físico, el caso que el cajero tiene
 * que reconocer de un vistazo: el Smart POS de Kushki y el datáfono
 * propio. Cualquier otro pendiente se anuncia como «esperando el cobro».
 */
const TERMINAL_METHODS: readonly string[] = ["kushki_card_terminal", "external_terminal"];

export function isTerminalMethod(method: string | null | undefined): boolean {
  return typeof method === "string" && TERMINAL_METHODS.includes(method);
}

/**
 * La pantalla a la que vuelve el cobro de un tiquete de caja. Vive acá
 * para que la ruta y su rótulo («Volver a la caja», no «Volver a
 * mesas») salgan del mismo sitio: `staffCheckoutRoutes` la usa para
 * decidir el destino y el checkout para decidir el texto.
 */
export const POS_HOME_HREF = "/operator/caja";

export const POS_RETURN_PARAM = "de";

export function posHomeHrefFrom(orderId: string): string {
  return `${POS_HOME_HREF}?${POS_RETURN_PARAM}=${encodeURIComponent(orderId)}`;
}

export function isPosHomeHref(href: string): boolean {
  return href.split("?")[0] === POS_HOME_HREF;
}
