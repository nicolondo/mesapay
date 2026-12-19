import type { Prisma } from "@prisma/client";
// Consumo automático de inventario por venta (ERP Fase A4).
//
// Cuando una orden queda `paid`, sus items explotan las recetas (A3) y
// descuentan insumos con movimientos `sale_consumption` (A1). Dos
// disparadores llaman consumeOrderStock: el hook de `order.paid` en el
// bus de eventos (best-effort, inmediato) y el cron de respaldo
// /api/cron/stock-consumption. Idempotente: Order.stockConsumedAt se
// reclama en la MISMA transacción que escribe los movimientos.
import { db } from "@/lib/db";
import { lockStock } from "@/lib/orderLock";
import { isModuleEnabled } from "@/lib/modules";
import { applyStockMovement } from "@/lib/erp/stock";
import { grossQty } from "@/lib/erp/recipes";

export type ConsumableItem = {
  menuItemId: string;
  qty: number;
  cancelledAt: Date | null;
  /** "cancel" | "comp" | null (null viejo = cancel, back-compat). */
  cancellationKind: string | null;
  roundCancelled: boolean;
  /** Selección de modificadores del comensal (OrderItem.modifierSelections). */
  modifierSelections?: unknown;
  /** Rappi especifica cantidad por topping. En salón/pickup la selección es un conjunto. */
  repeatedOptions?: boolean;
};

/** Delta de insumo de UNA opción de modificador (qtyBase con signo). */
export type ConsumptionModifierLine = {
  modifierId: string;
  optLabel: string;
  ingredientId: string;
  qtyBase: number;
  wastePct: number;
};

export type ConsumptionRecipe = {
  items: Array<{ ingredientId: string; qtyBase: number; wastePct: number }>;
  /** Deltas por opción de modificador (A4.mods). Puede ir vacío. */
  modifierItems: ConsumptionModifierLine[];
};

// Llave estable "modifierId + opción" (tupla JSON, sin ambigüedad) para
// emparejar la selección del comensal con el delta del modificador.
const optKey = (modifierId: string, optLabel: string): string =>
  JSON.stringify([modifierId, optLabel]);

/**
 * Llaves optKey(modifierId, label) de las opciones que el comensal eligió,
 * para ambos formatos de OrderItem.modifierSelections (radio: string;
 * checkbox: string[]). Labels vacíos/no-string se ignoran.
 */
export function selectedOptionKeys(selections: unknown): Set<string> {
  return new Set(optionQuantities(selections).keys());
}

function optionQuantities(selections: unknown) {
  const keys = new Map<string, number>();
  if (!selections || typeof selections !== "object" || Array.isArray(selections)) {
    return keys;
  }
  for (const [modId, v] of Object.entries(selections as Record<string, unknown>)) {
    const labels = typeof v === "string" ? [v] : Array.isArray(v) ? v : [];
    for (const lab of labels) {
      if (typeof lab === "string" && lab.trim()) {
        const key = optKey(modId, lab.trim());
        keys.set(key, (keys.get(key) ?? 0) + 1);
      }
    }
  }
  return keys;
}

/**
 * Matemática pura del consumo (testeable sin DB): agrega por insumo el
 * BRUTO total de los items consumibles.
 *
 * Reglas (spec D2 + A4.mods):
 * - Items vivos consumen; los comp también (se prepararon aunque no se
 *   cobren); los cancel y los de rounds cancelados no.
 * - Por línea de receta: bruto = neto/(1−merma%), redondeado a entero en
 *   unidad base, × qty del item.
 * - Modificadores elegidos: se suman/restan sus deltas (qtyBase con signo)
 *   por porción. Una venta NUNCA agrega stock: si un "quitar" excede a la
 *   base, el consumo de ese insumo se topa en 0 (no genera entrada).
 * - Plato sin receta no aporta nada.
 */
export function explodeOrderConsumption(
  items: ConsumableItem[],
  recipes: Map<string, ConsumptionRecipe>,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const it of items) {
    // The last explicit comp also marks its round cancelled. The dish was prepared.
    if ((it.roundCancelled || it.cancelledAt) && it.cancellationKind !== "comp") continue;
    if (it.qty <= 0) continue;
    const recipe = recipes.get(it.menuItemId);
    if (!recipe) continue;

    // Consumo por PORCIÓN (una unidad del plato) en base, por insumo: la
    // receta base más los deltas de las opciones elegidas.
    const perPortion = new Map<string, number>();
    for (const line of recipe.items) {
      const g = Math.round(grossQty(line.qtyBase, line.wastePct));
      perPortion.set(line.ingredientId, (perPortion.get(line.ingredientId) ?? 0) + g);
    }
    if (recipe.modifierItems.length > 0) {
      const selected = optionQuantities(it.modifierSelections);
      if (selected.size > 0) {
        for (const m of recipe.modifierItems) {
          const units = selected.get(optKey(m.modifierId, m.optLabel));
          if (!units) continue;
          // qtyBase puede ser negativo (quitar) → bruto también.
          const g = Math.round(grossQty(m.qtyBase, m.wastePct));
          perPortion.set(m.ingredientId, (perPortion.get(m.ingredientId) ?? 0) + g * (it.repeatedOptions ? units : 1));
        }
      }
    }

    for (const [ingredientId, perPortionQty] of perPortion) {
      const per = Math.max(0, perPortionQty); // clamp: una venta no agrega stock
      if (per <= 0) continue;
      const qty = per * it.qty;
      totals.set(ingredientId, (totals.get(ingredientId) ?? 0) + qty);
    }
  }
  return totals;
}

export type ConsumeResult =
  | { status: "consumed"; movements: number }
  | { status: "already" | "not_paid" | "not_found" | "modules_off" };

/**
 * Descuenta el inventario de UNA orden pagada. Seguro de llamar N veces
 * y desde varios workers a la vez (claim race-safe). Nunca debe tumbar
 * al caller del pago: los disparadores capturan y loguean.
 *
 * Con módulos inventory/recipes apagados la orden se marca consumida SIN
 * movimientos: activar los módulos después no retro-descuenta ventas
 * viejas (spec D2 — el arranque es conteo inicial y de ahí en adelante).
 */
export async function consumeOrderStock(orderId: string): Promise<ConsumeResult> {
  return db.$transaction(tx => consumeStockInTx(tx, orderId, "paid"), { timeout: 30_000 });
}

/** A release consumes only explicit comps, atomically with closing the empty bill. */
export async function consumeStockInTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  expectedStatus: "paid" | "cancelled",
): Promise<ConsumeResult> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      restaurantId: true,
      status: true,
      stockConsumedAt: true,
      isRappi: true,
      rappiOrder: { select: { consumeStock: true } },
      restaurant: {
        select: { enabledModules: true, inventoryExcludedCategories: true },
      },
    },
  });
  if (!order) return { status: "not_found" };
  if (order.status !== expectedStatus) return { status: "not_paid" };
  if (order.stockConsumedAt) return { status: "already" };

  const modulesOn =
    (!order.isRappi || order.rappiOrder?.consumeStock === true) &&
    isModuleEnabled(order.restaurant.enabledModules, "inventory") &&
    isModuleEnabled(order.restaurant.enabledModules, "recipes");

  // The same lock protects ingredient and dish tracking configuration.
  // Reading recipes under it prevents a payment consuming a dish just disabled.
  await lockStock(tx, order.restaurantId);
  let totals = new Map<string, number>();
  if (modulesOn) {
    const items = await tx.orderItem.findMany({
      where: expectedStatus === "cancelled"
        ? { AND: [{ orderId }, { cancellationKind: "comp" }] }
        : { orderId },
      select: {
        menuItemId: true,
        qty: true,
        cancelledAt: true,
        cancellationKind: true,
        modifierSelections: true,
        round: { select: { status: true } },
      },
    });
    // Las líneas libres (servicios, bonos) no salen de la carta y no tienen
    // receta: no descuentan inventario. Se excluyen antes de explotar el
    // consumo para no buscarles una receta que no existe.
    const menuLines = items.filter(
      (i): i is typeof i & { menuItemId: string } => i.menuItemId !== null,
    );
    const menuItemIds = [...new Set(menuLines.map((i) => i.menuItemId))];
    const recipes = await tx.recipe.findMany({
      where: {
        restaurantId: order.restaurantId,
        menuItemId: { in: menuItemIds },
        menuItem: { trackInventory: true },
      },
      select: {
        menuItemId: true,
        items: {
          select: { ingredientId: true, qtyBase: true, wastePct: true },
        },
        modifierItems: {
          select: {
            modifierId: true,
            optLabel: true,
            ingredientId: true,
            qtyBase: true,
            wastePct: true,
          },
        },
      },
    });
    const recipeMap = new Map<string, ConsumptionRecipe>(
      recipes
        .filter((r) => r.menuItemId)
        .map((r) => [
          r.menuItemId!,
          { items: r.items, modifierItems: r.modifierItems },
        ]),
    );
    totals = explodeOrderConsumption(
      menuLines.map((i) => ({
        menuItemId: i.menuItemId,
        qty: i.qty,
        cancelledAt: i.cancelledAt,
        cancellationKind: i.cancellationKind,
        roundCancelled: i.round?.status === "cancelled",
        modifierSelections: i.modifierSelections,
        repeatedOptions: order.isRappi,
      })),
      recipeMap,
    );

    // Categorías sin inventario: sus insumos no consumen stock aunque la
    // receta los use (agua de la llave, servicios, etc.).
    const excluded = order.restaurant.inventoryExcludedCategories;
    if (excluded.length > 0 && totals.size > 0) {
      const ings = await tx.ingredient.findMany({
        where: { id: { in: [...totals.keys()] } },
        select: { id: true, category: true },
      });
      const skip = new Set(excluded);
      for (const ing of ings) {
        if (ing.category && skip.has(ing.category)) totals.delete(ing.id);
      }
    }
  }

  // Claim idempotente: si otro worker ya marcó, no tocamos nada.
  const claim = await tx.order.updateMany({
    where: { id: orderId, status: expectedStatus, stockConsumedAt: null },
    data: { stockConsumedAt: new Date() },
  });
  if (claim.count === 0) return { status: "already" as const };

  let movements = 0;
  for (const [ingredientId, qtyBase] of totals) {
    const result = await applyStockMovement(
      tx,
      {
        restaurantId: order.restaurantId,
        ingredientId,
        kind: "sale_consumption",
        qtyBase,
        orderId,
      },
      // Un insumo descatalogado con receta viva sigue consumiendo —
      // mismo criterio que los cierres de conteo.
      { allowInactive: true, skipUntracked: true },
    );
    if (result) movements++;
  }
  return modulesOn
    ? { status: "consumed" as const, movements }
    : { status: "modules_off" as const };

}

/**
 * Barrido de respaldo (cron): procesa órdenes pagadas sin consumir de las
 * todos los períodos. Cubre caídas del proceso, deploys a mitad de pago y paths
 * que no publiquen `order.paid`.
 */
export async function sweepUnconsumedOrders(): Promise<{
  scanned: number;
  consumed: number;
  modulesOff: number;
  errors: number;
}> {
  const orders = await db.order.findMany({
    where: { status: "paid", stockConsumedAt: null, paidAt: { not: null }, OR: [{ stockConsumptionRetryAt: null }, { stockConsumptionRetryAt: { lte: new Date() } }] },
    select: { id: true, stockConsumptionAttempts: true },
    orderBy: { paidAt: "asc" },
    take: 500,
  });
  let consumed = 0;
  let modulesOff = 0;
  let errors = 0;
  const startedAt = Date.now();
  let scanned = 0;
  for (const o of orders) {
    if (Date.now() - startedAt > 45_000) break;
    scanned++;
    try {
      const r = await consumeOrderStock(o.id);
      if (r.status === "consumed") consumed++;
      else if (r.status === "modules_off") modulesOff++;
    } catch (err) {
      errors++;
      const delay = Math.min(86400_000, 60_000 * 2 ** Math.min(o.stockConsumptionAttempts, 10));
      await db.order.updateMany({ where: { id: o.id, stockConsumedAt: null }, data: {
        stockConsumptionAttempts: { increment: 1 }, stockConsumptionRetryAt: new Date(Date.now() + delay),
      } });
      console.error(`[consumption] sweep order ${o.id}`, err);
    }
  }
  return { scanned, consumed, modulesOff, errors };
}
