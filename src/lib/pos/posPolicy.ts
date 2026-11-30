import { db } from "@/lib/db";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { staffForRestaurant, OPERATOR_ROLES } from "@/lib/staffAccess";
import { isChargeBlocked } from "@/lib/chargeGuard";

/**
 * QUIÉN PUEDE USAR LA CAJA — una sola política, compartida por la página
 * y por todas las rutas que escriben un tiquete.
 *
 * Antes había dos: la página colgaba del layout de `/operator` (que sólo
 * deja pasar a la administración) y la API aceptaba `CHECKOUT_STAFF_ROLES`
 * (que incluye mesero y terminal). Resultado: a un mesero la pantalla le
 * daba 404 pero la API le abría, renombraba y descartaba tiquetes del
 * comercio entero, sin respetar su alcance de mesas.
 *
 * Los roles son los del layout de `/operator`: la caja es una pantalla de
 * administración del local. El admin de plataforma entra impersonando,
 * como en cualquier otro ajuste. Si algún día el mesero debe cobrar en
 * caja, se amplía ACÁ y las dos puertas cambian juntas.
 */
export const POS_ROLES = OPERATOR_ROLES;

export function posRoleAllowed(role: string | null | undefined): boolean {
  return !!role && (POS_ROLES as readonly string[]).includes(role);
}

export type PosDenial = {
  error: "no_restaurant" | "forbidden" | "charge_admin_only" | "pos_disabled";
  status: 400 | 403 | 404;
};
export type PosGrant = { restaurantId: string; userId: string; role: string };

export function posDenied(access: PosGrant | PosDenial): access is PosDenial {
  return "error" in access;
}

/**
 * Resuelve el acceso a la caja del comercio activo.
 *
 * `expectRestaurantId` lo usa la ruta compartida de pedidos, donde el
 * comercio sale del slug de la URL: si no coincide con el comercio activo
 * de quien llama, no es su caja.
 *
 * El `posEnabled` que se lee acá es el de ESTE instante y vale para las
 * operaciones sobre filas que ya existen. La creación de la PRIMERA fila
 * `pos` vuelve a comprobarlo dentro de la transacción, bajo el lock del
 * pool, porque ahí sí hay una carrera con el apagado del interruptor
 * (ver `openPosTicketInTx`).
 */
export async function posAccess(expectRestaurantId?: string): Promise<PosGrant | PosDenial> {
  const restaurantId = await getActiveRestaurantId();
  if (!restaurantId) return { error: "no_restaurant", status: 400 };
  if (expectRestaurantId && expectRestaurantId !== restaurantId) {
    return { error: "forbidden", status: 403 };
  }
  const session = await staffForRestaurant(restaurantId, [...POS_ROLES]);
  if (!session?.user) return { error: "forbidden", status: 403 };
  // «Solo el administrador inicia el cobro»: un tiquete de caja ES el
  // inicio de un cobro, así que vale el mismo guard que el resto.
  if (await isChargeBlocked(session.user.role, restaurantId)) {
    return { error: "charge_admin_only", status: 403 };
  }
  const tenant = await db.restaurant.findUnique({
    where: { id: restaurantId },
    select: { posEnabled: true },
  });
  // Apagado ⇒ la caja no existe para este comercio. 404 y no 403: no es un
  // permiso que le falte a esta persona, es una función que no tiene.
  if (!tenant?.posEnabled) return { error: "pos_disabled", status: 404 };
  return { restaurantId, userId: session.user.id, role: session.user.role };
}
