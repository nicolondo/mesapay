/**
 * Tope de unidades por LÍNEA de una ronda, el que valida
 * `POST /api/tenant/[slug]/orders`. Vive acá para que el cliente que arma
 * el carrito (la caja, la carta) pueda frenar antes de mandar: con el
 * límite sólo en el servidor, el cajero sumaba hasta 21 de un plato y el
 * endpoint rebotaba el tiquete ENTERO, sin decir cuál sobraba.
 *
 * El comensal conserva el límite de 20. El personal del comercio necesita
 * cantidades mayores para grupos y eventos; su permiso lo resuelve el
 * servidor a partir de la sesión, nunca desde `?op=1` o el cuerpo.
 */
export const ROUND_ITEM_MAX_QTY = 20;
export const STAFF_ROUND_ITEM_MAX_QTY = 999;

export function roundItemMaxQty(isStaff: boolean): number {
  return isStaff ? STAFF_ROUND_ITEM_MAX_QTY : ROUND_ITEM_MAX_QTY;
}
