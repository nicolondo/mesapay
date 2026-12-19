import { lockOrder } from "@/lib/orderLock";
import { POS_ROUND_UNPAID, posRoundUnpaidInTx } from "@/lib/pos/posPrepaid";
import { requireMutableOrderInTx, recomputeOrderLinesInTx } from "@/lib/orders";
import { secureApi } from "@/lib/secureApi";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { auth } from "@/auth";
import { getActiveRestaurantId } from "@/lib/activeRestaurant";
import { publishOrderEvent } from "@/lib/events";
import { sendPushToMeserosForTable } from "@/lib/push";
import { assertCancellationAllowed, preparationHistoryData } from "@/lib/orders/cancellationPolicy";
import { itemKitchenStatusData } from "@/lib/kds/roundStatus";

const schema = z.discriminatedUnion("status", [
  z.object({
    status: z.enum(["placed", "in_kitchen", "ready"]),
  }),
  z.object({
    status: z.literal("cancelled"),
    // Required, but trimmed lazily so a single-space submit fails the
    // min(3) check instead of sneaking through.
    reason: z.string().trim().min(3).max(240),
    // If true, also flip MenuItem.available=false for every distinct menu
    // item in the cancelled round. Used when the cook flags an out-of-stock
    // dish so it disappears from the live menu immediately.
    markUnavailable: z.boolean().default(false),
  }),
]);

async function PATCHHandler(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  // Quien marca: cocina (desde /cocina), bar (desde /bar), mesero
  // (desde Salón cuando entrega una ronda completa) o el operador
  // (desde /operator/kitchen o impersonando como platform_admin).
  if (
    !session?.user ||
    (session.user.role !== "operator" &&
      session.user.role !== "platform_admin" && session.user.role !== "group_admin" &&
      session.user.role !== "kitchen" &&
      session.user.role !== "bar" &&
      session.user.role !== "mesero")
  ) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "invalid" }, { status: 400 });

  const round = await db.round.findUnique({
    where: { id },
    include: { order: true },
  });
  if (!round) return NextResponse.json({ error: "not found" }, { status: 404 });
  const activeId = await getActiveRestaurantId();
  if (round.order.restaurantId !== activeId) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  if (round.order.isRappi && (parsed.data.status === "cancelled" || round.order.status === "cancelled")) {
    return NextResponse.json({ error: "rappi_managed" }, { status: 409 });
  }

  const blocked = await db.$transaction(async (tx) => {
    await lockOrder(tx, round.orderId);
    const current = await tx.round.findUniqueOrThrow({ where: { id: round.id }, include: { order: { include: { table: { select: { kind: true } } } } } });
    if (current.status === "cancelled") {
      if (parsed.data.status === "cancelled") return;
      throw new Error("order_closed");
    }
    if (current.order.status === "cancelled") throw new Error("order_closed");
    // UNA RONDA DE CAJA SIN COBRAR NO AVANZA. «Empezar todo» o «Marcar
    // todo listo» la sacarían de `open` y la comida saldría sin haberse
    // pagado. Cancelarla sí se puede: un tiquete que nadie pagó se tira.
    // Mismo guard que las otras dos rutas. Ver src/lib/pos/posPrepaid.ts.
    if (
      parsed.data.status !== "cancelled" &&
      (await posRoundUnpaidInTx(tx, {
        tableKind: current.order.table.kind,
        roundId: current.id,
      }))
    ) {
      return POS_ROUND_UNPAID;
    }
    const now = new Date();

    if (parsed.data.status === "cancelled") {
      const orderRow = await requireMutableOrderInTx(tx, round.orderId);
      // Cancellation path: stamp who/when/why on the round and pull its
      // items out of every downstream view. We also subtract the cancelled
      // items' value from the order subtotal so the customer's outstanding
      // amount drops in real time — provided the order isn't paid yet.
      const items = await tx.orderItem.findMany({
        where: { roundId: round.id },
      });
      assertCancellationAllowed(session.user.role, items.filter((item) => !item.cancelledAt), current.order.table.kind);
      await tx.round.update({
        where: { id: round.id },
        data: {
          status: "cancelled",
          cancelledAt: now,
          cancelledByEmail: session.user.email,
          cancellationReason: parsed.data.reason,
        },
      });
      // Items follow the round into the "cancelled" bucket so the cancelled
      // round can never resurface on the kitchen board even if someone
      // bumps an item directly.
      await tx.orderItem.updateMany({
        where: { roundId: round.id },
        data: { kitchenStatus: "ready", servedAt: null },
      });

      await recomputeOrderLinesInTx(tx, round.orderId);

      // Optional: flip the menu items in this round to unavailable so the
      // dish stops showing in the customer menu. Triggered when the cook
      // explicitly says "no está disponible" — see CANCEL_PRESETS.
      if (parsed.data.markUnavailable && items.length > 0) {
        // Las líneas libres no apuntan a ningún plato: se descartan.
        const menuItemIds = Array.from(
          new Set(
            items
              .map((i) => i.menuItemId)
              .filter((id): id is string => id !== null),
          ),
        );
        await tx.menuItem.updateMany({
          where: {
            id: { in: menuItemIds },
            restaurantId: round.order.restaurantId,
          },
          data: { available: false },
        });
      }

      // If every other round of this order is already cancelled, the order
      // itself has nothing left to track — close it. Otherwise it would
      // stick around on the mesas grid with 0 items + ghost action buttons.
      const activeRoundCount = await tx.orderItem.count({
        where: { orderId: round.orderId, cancelledAt: null, OR: [{ roundId: null }, { round: { status: { not: "cancelled" } } }] },
      });
      if (
        activeRoundCount === 0 &&
        orderRow &&
        orderRow.status !== "paid" &&
        orderRow.status !== "paying"
      ) {
        await tx.order.update({
          where: { id: round.orderId },
          data: { status: "cancelled" },
        });
      }
      return;
    }

    const data: {
      status: "placed" | "in_kitchen" | "ready";
      readyAt: Date | null;
      kitchenStartedAt?: Date;
    } = {
      status: parsed.data.status,
      readyAt: parsed.data.status === "ready" ? now : null,
    };
    // First time moving into the kitchen: stamp the start so ETAs can subtract
    // elapsed cook time. Re-entering from "ready" keeps the original stamp.
    if (parsed.data.status === "in_kitchen" && !current.kitchenStartedAt) {
      data.kitchenStartedAt = now;
    }
    await tx.round.update({
      where: { id: round.id },
      data,
    });
    // Cascade to all items in the round. The per-item state is the source of
    // truth for the kitchen board; this keeps the bulk "Empezar todo" /
    // "Marcar todo listo" buttons working.
    const liveItems = await tx.orderItem.findMany({ where: { roundId: round.id, cancelledAt: null } });
    for (const item of liveItems) {
      await tx.orderItem.update({
        where: { id: item.id },
        data: {
          ...itemKitchenStatusData(item, parsed.data.status, now),
          ...preparationHistoryData(item, { kitchenStatus: parsed.data.status }, now, current.order.table.kind),
        },
      });
    }
    // Bubble aggregate status to order: if any round is in_kitchen, order = in_kitchen.
    // If all rounds are ready, order = ready. Don't clobber an already-paid
    // order — counter-mode is prepay so the order hits "paid" before the
    // kitchen starts, and we'd otherwise lose the paid flag on every flip.
    const currentOrder = await tx.order.findUnique({
      where: { id: round.orderId },
      select: { status: true },
    });
    if (
      currentOrder &&
      currentOrder.status !== "paid" &&
      currentOrder.status !== "paying"
    ) {
      // Only non-cancelled rounds contribute to the aggregate — a cancelled
      // round shouldn't hold an order at "in_kitchen" forever.
      const rounds = await tx.round.findMany({
        where: { orderId: round.orderId, status: { not: "cancelled" } },
      });
      let orderStatus: "placed" | "in_kitchen" | "ready" = "placed";
      if (rounds.some((r) => r.status === "in_kitchen")) orderStatus = "in_kitchen";
      if (rounds.length > 0 && rounds.every((r) => r.status === "ready"))
        orderStatus = "ready";
      await tx.order.update({
        where: { id: round.orderId },
        data: { status: orderStatus },
      });
    }
  });

  if (blocked === POS_ROUND_UNPAID) {
    return NextResponse.json({ error: POS_ROUND_UNPAID }, { status: 409 });
  }

  if (parsed.data.status === "cancelled") {
    publishOrderEvent(round.order.restaurantId, {
      type: "order.round_cancelled",
      orderId: round.orderId,
      roundId: round.id,
      reason: parsed.data.reason,
    });
    // Also bump the generic update so any non-specialised subscriber (the
    // mesas grid, the kitchen board) refreshes too.
    publishOrderEvent(round.order.restaurantId, {
      type: "order.updated",
      orderId: round.orderId,
    });
  } else {
    publishOrderEvent(round.order.restaurantId, {
      type: parsed.data.status === "ready" ? "order.ready" : "order.updated",
      orderId: round.orderId,
    });

    // Native push a los meseros asignados a la mesa cuando el round
    // pasa a "ready" — así el mesero sabe sin mirar la app que tiene
    // platos esperando ser entregados. Fire-and-forget para no
    // bloquear la respuesta del cocinero.
    if (parsed.data.status === "ready" && round.order.tableId) {
      void (async () => {
        const table = await db.table.findUnique({
          where: { id: round.order.tableId! },
          select: { number: true, label: true },
        });
        if (!table || table.number < 0) return;
        const where = table.label ?? `Mesa ${table.number}`;
        await sendPushToMeserosForTable(round.order.restaurantId, table.number, {
          title: `${where}: listo para entregar`,
          body: "Pasa por cocina a recoger",
          tag: `ready-${round.orderId}-${round.id}`,
          url: "/mesero/salon",
        });
      })().catch((err) => console.error("[push:round_ready]", err));
    }
  }

  return NextResponse.json({ ok: true });
}

export const PATCH = secureApi(PATCHHandler);
