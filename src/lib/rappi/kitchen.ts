import { randomUUID } from "node:crypto";
import type { Prisma, RappiOrder, RappiStore } from "@prisma/client";
import { getTranslations } from "next-intl/server";
import { db } from "@/lib/db";
import { autoFireRoundInTx } from "@/lib/kds/autoFire";
import { staffLocaleForCountry, notifyAutoFiredTickets } from "@/lib/kds/autoFireTickets";
import { normalizeModifiers } from "@/lib/modifiers";
import { lockOrder } from "@/lib/orderLock";
import { isAutoReadyStation, resolveStation } from "@/lib/prep";
import { shortCode } from "@/lib/shortCode";
import { consumeOrderStock } from "@/lib/erp/consumption";
import { cents, productSales, unitWithToppings, type Item } from "./payload";
import { RappiError } from "./contract";

type Tx = Prisma.TransactionClient;
export function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value));
}

export async function changed(tx: Tx, restaurantId: string, rappiOrderId: string) {
  await tx.platformEvent.create({ data: {
    restaurantId, payload: { type: "rappi.updated", rappiOrderId },
  } });
}

export async function loadMappings(tx: Tx, restaurantId: string) {
  const rows = await tx.rappiMapping.findMany({
    where: { restaurantId, menuItem: { restaurantId, category: { restaurantId } } },
    include: { menuItem: { select: {
      id: true, modifiers: true, prepMinutes: true, prepStation: true,
      category: { select: { kind: true, prepStation: true, barSubStation: true } },
    } } },
  });
  const key = (scope: string, by: string, value: string) => JSON.stringify([scope, by, value]);
  const byKey = new Map(rows.map(m => [key(m.scope, m.by, m.value), m]));
  function find(item: Item, scope: string) {
    for (const by of ["id", "sku", "name"] as const) {
      const value = item[by]?.trim();
      if (!value) continue;
      const row = byKey.get(key(scope, by, value));
      if (row) return row;
    }
  }
  return (item: Item) => {
    const menu = find(item, "")?.menuItem;
    const mods = normalizeModifiers(menu?.modifiers);
    const selections = new Map<string, string[]>();
    const extra: string[] = [];
    let unmapped = !menu;
    function topping(child: Item, multiplier: number): Item {
      const qty = multiplier * child.quantity;
      const row = menu && find(child, menu.id);
      const mod = mods.find(m => m.id === row?.modifierId && m.opts.some(o => o.label === row.optionLabel));
      const label = row?.optionLabel;
      const mapped = !!(mod && label);
      if (!mapped) unmapped = true;
      if (mod && label) {
        const chosen = selections.get(mod.id) ?? [];
        chosen.push(...Array<string>(qty).fill(label));
        selections.set(mod.id, chosen);
      }
      if (!mapped || qty > 1 || child.comments) {
        extra.push([qty + " × " + child.name, child.comments].filter(Boolean).join(" · "));
      }
      return {
        ...child, mapped, modifierId: mod?.id, optionLabel: mapped ? label : undefined,
        subitems: child.subitems.map(x => topping(x, qty)),
      };
    }
    const snapshot = { ...item, mapped: !!menu, menuItemId: menu?.id, subitems: item.subitems.map(x => topping(x, 1)) };
    return { menu, snapshot, selections: Object.fromEntries(selections), extra, unmapped };
  };
}

// Serializa la materialización y las cancelaciones. Nunca esperar HTTP con el bloqueo tomado.
export async function locked(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM "RappiOrder" WHERE id = ${id} FOR UPDATE`;
  return tx.rappiOrder.findUniqueOrThrow({ where: { id } });
}

export async function toKitchen(id: string, store: RappiStore) {
  const restaurantId = store.restaurantId;
  const tenant = await db.restaurant.findUniqueOrThrow({ where: { id: restaurantId }, select: {
    country: true, hasBar: true, barSubStations: true, kitchenAutoFire: true, barAutoFire: true,
  } });
  const locale = staffLocaleForCountry(tenant.country);
  const t = await getTranslations({ locale, namespace: "kitchen" });
  const result = await db.$transaction(async tx => {
    // Sólo restauración toma el lock exclusivo. No serializar pedidos entre sí.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${restaurantId}), 947)`;
    const row = await locked(tx, id);
    if (row.storeKey !== store.id || row.state !== "taken" || row.orderId) throw new RappiError("conflict");
    const now = new Date();
    const table = await tx.table.upsert({
      where: { restaurantId_number: { restaurantId, number: -1 } },
      create: { restaurantId, number: -1, kind: "pickup", qrToken: randomUUID(), reservable: false },
      update: {},
    });
    const totalCents = cents((row.totals as { total_order: number }).total_order);
    const pickupName = t("rappiPickup", { id: row.externalId });
    const order = await tx.order.create({ data: {
      restaurantId, tableId: table.id, shortCode: shortCode(), isRappi: true, locale,
      orderType: "pickup", pickupName, placedAt: now, status: "paid", paidAt: now,
      ...productSales(row.items as Item[], (row.discounts ?? []) as unknown[]),
      subtotalCents: totalCents, totalCents, etaMinutes: row.cookingMinutes,
      readyEta: new Date((row.takenAt ?? now).getTime() + (row.cookingMinutes ?? 0) * 60000),
      stockConsumedAt: row.consumeStock ? null : now,
    } });
    const orderId = order.id;
    const round = await tx.round.create({ data: { orderId, seq: 1, status: "placed" } });
    const map = await loadMappings(tx, restaurantId);
    const lines = (row.items as Item[]).map(map);
    const items = lines.map(({ menu, snapshot, selections, extra, unmapped }) => {
      const station = menu ? resolveStation(menu.prepStation, menu.category.prepStation) : "kitchen";
      const auto = isAutoReadyStation(station, tenant.hasBar);
      const notes = [unmapped && t("rappiUnmapped"), snapshot.comments, ...extra].filter(Boolean).join(" · ");
      return {
        orderId, roundId: round.id, menuItemId: menu?.id, qty: snapshot.quantity,
        nameSnapshot: snapshot.name, priceCentsSnapshot: unitWithToppings(snapshot),
        // Como una línea de carta sin factura, el análisis aplica la tarifa vigente.
        modifierSelections: selections,
        notes: notes || null, guestName: pickupName, station, categoryKind: menu?.category.kind,
        barSubStation: station === "bar" && tenant.barSubStations.length ? menu?.category.barSubStation : null,
        prepMinutesSnapshot: menu?.prepMinutes, kitchenStatus: auto ? "ready" : "placed",
      } satisfies Prisma.OrderItemCreateManyInput;
    });
    await tx.orderItem.createMany({ data: items });
    if (items.every(i => i.kitchenStatus === "ready"))
      await tx.round.update({ where: { id: round.id }, data: { status: "ready", readyAt: now } });
    const groups = await autoFireRoundInTx(tx, { roundId: round.id, flags: tenant, now });
    await tx.payment.create({ data: {
      orderId, method: "rappi", status: "approved", amountCents: totalCents,
      settledAt: now, requestKey: "rappi:" + id,
    } });
    await tx.rappiOrder.update({ where: { id }, data: {
      state: "accepted", orderId, items: json(lines.map(l => l.snapshot)), lastError: null,
    } });
    await changed(tx, restaurantId, id);
    await tx.platformEvent.create({ data: { restaurantId, orderId, payload: { type: "order.updated", orderId } } });
    return { orderId, rounds: [{ roundId: round.id, groups }], consumeStock: row.consumeStock };
  });
  await notifyAutoFiredTickets({ restaurantId, ...result });
  // Una cancelación puede llegar mientras se encolan las comandas tras el commit.
  if (await db.rappiOrder.count({ where: { id, state: "cancelled" } })) {
    await printCancellation(db, restaurantId, result.orderId);
  }
  if (result.consumeStock) {
    // Si falla, el barrido normal de órdenes pagadas lo reintenta.
    await consumeOrderStock(result.orderId).catch(() => {});
  }
}

async function printCancellation(tx: Tx, restaurantId: string, orderId: string) {
  const originals = await tx.printJob.findMany({
    where: { restaurantId, orderId, kind: "kitchen_ticket", printer: { active: true, restaurantId },
      NOT: { dedupeKey: { startsWith: "rappi_cancel:" } } },
    select: { id: true, printerId: true, roundId: true, payload: true, restaurant: { select: { country: true } } },
  });
  if (!originals.length) return;
  const t = await getTranslations({ locale: staffLocaleForCountry(originals[0].restaurant.country), namespace: "rappi" });
  // Misma estación, destino y ancho de papel que cada comanda emitida.
  await tx.printJob.createMany({ skipDuplicates: true, data: originals.map(job => {
    const payload = job.payload as { v: number; ticket: object };
    return {
      restaurantId, printerId: job.printerId, roundId: job.roundId, orderId,
      kind: "kitchen_ticket", dedupeKey: "rappi_cancel:" + job.id,
      payload: json({ ...payload, ticket: { ...payload.ticket, stationLine: t("cancelPrint"),
        noticeLine: t("stopPrep"), orderNote: t("stopPrep") } }),
    };
  }) });
}

export async function cancel(tx: Tx, restaurantId: string, row: RappiOrder, reason: string) {
  const now = new Date();
  await tx.rappiOrder.update({ where: { id: row.id }, data: {
    state: "cancelled", cancelledAt: now, cancellation: reason,
  } });
  const orderId = row.orderId;
  if (!orderId) return;
  await lockOrder(tx, orderId);
  await tx.order.update({ where: { id: orderId, restaurantId, isRappi: true }, data: { status: "cancelled" } });
  await printCancellation(tx, restaurantId, orderId);
  const cancelled = { cancelledAt: now, cancellationReason: reason };
  const round = await tx.round.update({
    where: { orderId_seq: { orderId, seq: 1 } }, data: { status: "cancelled", ...cancelled },
  });
  await tx.orderItem.updateMany({ where: { orderId, cancelledAt: null }, data: { ...cancelled, cancellationKind: "cancel" } });
  await tx.platformEvent.create({ data: {
    restaurantId, orderId, payload: { type: "order.round_cancelled", rappi: true, orderId, roundId: round.id, reason },
  } });
}
