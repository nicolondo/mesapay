import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { recordAuditEvent } from "@/lib/auditLog";
import { POS_SCREEN_NOT_SHIPPED, canEnablePos } from "@/lib/pos/posSettings";
import { lockPosTickets } from "@/lib/pos/posTicket";

/**
 * Guarda los interruptores del POS de mostrador del comercio activo:
 *
 *   - enabled:      enciende la pantalla de caja (apagado por defecto).
 *   - tipSuggested: ¿se sugiere propina al cobrar en caja?
 *   - printTicket:  ¿tiquete impreso en cada cobro? null = el default del
 *                   modo de servicio (src/lib/pos/posSettings.ts).
 *
 * Lo activa el DUEÑO del comercio desde /operator/settings/caja — los
 * mismos roles que el resto de la configuración del comercio (el admin de
 * plataforma entra impersonando, como en cualquier otro ajuste).
 */

const putBody = z.object({
  enabled: z.boolean().optional(),
  tipSuggested: z.boolean().optional(),
  // `null` es una elección válida: "volver al default del modo de servicio".
  printTicket: z.boolean().nullable().optional(),
});

async function PUTHandler(req: Request) {
  const session = await auth();
  if (
    !session?.user ||
    (session.user.role !== "operator" &&
      session.user.role !== "platform_admin" &&
      session.user.role !== "group_admin")
  ) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const restaurantId = await getActiveRestaurantId();
  if (!restaurantId) {
    return NextResponse.json({ error: "no_restaurant" }, { status: 400 });
  }

  const body = await req.json().catch(() => null);
  const parsed = putBody.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  // Mientras la pantalla de caja no se haya publicado, ENCENDERLA es un
  // piloto: sólo el `platform_admin` (ver `canEnablePos`), con el rol de
  // su SESIÓN real y nunca con un parámetro. Ninguna fila `pos` debe
  // nacer en un comercio que nadie está acompañando (ver
  // src/lib/pos/posTableKind.ts). Apagarlo se permite siempre.
  // 409 y no 403: no es un permiso que falte para siempre, es que
  // todavía no es el momento. El cliente traduce por CÓDIGO.
  if (parsed.data.enabled === true && !canEnablePos(session.user.role)) {
    return NextResponse.json({ error: POS_SCREEN_NOT_SHIPPED }, { status: 409 });
  }

  const data: {
    posEnabled?: boolean;
    posTipSuggested?: boolean;
    posPrintTicket?: boolean | null;
  } = {};
  if (parsed.data.enabled !== undefined) data.posEnabled = parsed.data.enabled;
  if (parsed.data.tipSuggested !== undefined) {
    data.posTipSuggested = parsed.data.tipSuggested;
  }
  if (parsed.data.printTicket !== undefined) {
    data.posPrintTicket = parsed.data.printTicket;
  }

  if (Object.keys(data).length === 0) {
    return NextResponse.json({ error: "nothing_to_update" }, { status: 400 });
  }

  if (data.posEnabled === undefined) {
    await db.restaurant.update({ where: { id: restaurantId }, data });
  } else {
    // ENCENDER O APAGAR SE SERIALIZA CON ABRIR TIQUETES. Sin esto, una
    // apertura que ya estaba esperando el lock del pool podía crear su
    // fila `pos` DESPUÉS del apagado, y esa fila ya no se borra (la FK
    // `Order.tableId` es RESTRICT). Tomando el mismo lock, o la apertura
    // termina antes de que se apague, o ve el apagado ya commiteado y no
    // crea nada. Ver `openPosTicketInTx`.
    await db.$transaction(async (tx) => {
      await lockPosTickets(tx, restaurantId);
      await tx.restaurant.update({ where: { id: restaurantId }, data });
    });
  }

  await recordAuditEvent({
    kind: "restaurant.pos.update",
    restaurantId,
    target: { type: "restaurant", id: restaurantId },
    summary: "Editó la configuración del POS de mostrador",
    diff: { after: parsed.data },
  });

  return NextResponse.json({ ok: true });
}

export const PUT = secureApi(PUTHandler);
