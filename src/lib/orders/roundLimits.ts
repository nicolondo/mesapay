/**
 * Tope de unidades por LÍNEA de una ronda, el que valida
 * `POST /api/tenant/[slug]/orders`. Vive acá para que el cliente que arma
 * el carrito (la caja, la carta) pueda frenar antes de mandar: con el
 * límite sólo en el servidor, el cajero sumaba hasta 21 de un plato y el
 * endpoint rebotaba el tiquete ENTERO, sin decir cuál sobraba.
 *
 * Es el mismo número de siempre; esto no lo cambia, sólo lo nombra.
 */
export const ROUND_ITEM_MAX_QTY = 20;
