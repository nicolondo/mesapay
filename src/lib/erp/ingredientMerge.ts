import { createHash } from "node:crypto";
import { Prisma, type StockCountItem } from "@prisma/client";
import { db } from "@/lib/db";
import { recordAuditEvent } from "@/lib/auditLog";
import { isModuleEnabled } from "@/lib/modules";
import type { MeasureKind } from "./units";
import { lockStock } from "@/lib/orderLock";
import { EXPENSE_TX_OPTS } from "./expenseLocks";
import { runExpenseTx } from "./expenseTxRetry";
import { mergeEvents } from "./ingredientMergeHistory";
import type { Snapshot as CountSnapshot } from "./stockCounts";
import { grossQty } from "./recipes";
import { effectiveCountParts, isValidCountParts } from "./stockCountParts";

type Tx = Prisma.TransactionClient;
type Args = {
  restaurantId: string;
  sourceId: string;
  targetId: string;
  confirm?: { token: string; userId: string; summary: (source: string, target: string) => string };
};
type Pack = { label: string; contentQty: number };
export type MergeBlockDetails =
  | { kind: "pack"; supplierName: string; measureKind: MeasureKind; source: Pack; target: Pack; canViewSuppliers: boolean }
  | { kind: "tax"; purchases: { number: number; createdAt: string }[] }
  | { kind: "ledger"; name: string; measureKind: MeasureKind; qtyDiffBase: number; valueDiffCents: number };

export class MergeError extends Error {
  constructor(readonly code: "same" | "missing" | "inactive" | "units" | "tracking" | "prepared" |
    "count" | "recipe" | "pack" | "limit" | "valuation" | "tax" | "stale" | "ownership" | "actor" | "ledger",
    readonly details?: MergeBlockDetails) {
    super(code);
  }
}

function add(a: number, b: number) {
  const total = a + b;
  if (total < -2147483648 || total > 2147483647) throw new MergeError("limit");
  return total;
}

type Level = { qtyBase: number; totalValueCents: number };
export function combinedLevel(a: Level, b: Level) {
  // Never round and multiply back an average. Stock uses signed integer
  // quantities and cents, and has no average for non-positive balances.
  const qtyBase = add(a.qtyBase, b.qtyBase);
  const totalValueCents = add(a.totalValueCents, b.totalValueCents);
  if (totalValueCents && Math.sign(totalValueCents) !== Math.sign(qtyBase)) throw new MergeError("valuation");
  return { qtyBase, totalValueCents };
}

type Line = { id: string; qtyBase: number; wastePct: number; recipeId: string };
const gross = (line: Line) => Math.round(grossQty(line.qtyBase, line.wastePct));

function collisions<T extends Line>(from: T[], to: T[], key: (line: T) => string) {
  const byKey = new Map(to.map((line) => [key(line), line]));
  return from.flatMap((line) => {
    const other = byKey.get(key(line));
    if (!other) return [];
    const qtyBase = add(line.qtyBase, other.qtyBase);
    // Preserve both the net quantity and what a sale actually deducts.
    if (line.wastePct !== other.wastePct || gross(line) + gross(other) !== gross({ ...line, qtyBase })) {
      throw new MergeError("recipe");
    }
    return [{ line, other, qtyBase }];
  });
}

function combineCount(a: StockCountItem, b: StockCountItem) {
  const sum = (x: number | null, y: number | null) => x == null ? y : y == null ? x : add(x, y);
  const parts = (x: number | null, list: number[]) => x == null ? [] : effectiveCountParts(x, list);
  const result = {
    expectedQty: add(a.expectedQty, b.expectedQty),
    countedQty: sum(a.countedQty, b.countedQty),
    preliminaryQty: sum(a.preliminaryQty, b.preliminaryQty),
    finalExpectedQty: sum(a.finalExpectedQty, b.finalExpectedQty),
    countedParts: [...parts(a.countedQty, a.countedParts), ...parts(b.countedQty, b.countedParts)],
    preliminaryParts: [...parts(a.preliminaryQty, a.preliminaryParts), ...parts(b.preliminaryQty, b.preliminaryParts)],
  };
  if (!isValidCountParts(result.countedQty, result.countedParts)
    || !isValidCountParts(result.preliminaryQty, result.preliminaryParts)) throw new MergeError("limit");
  return result;
}

// A closed recount freezes quantities and reasons at the start of the
// final count. Combine that snapshot, never the current stock levels.
function combineRecount(value: Prisma.JsonValue, source: string, target: string) {
  const snapshot = value as Partial<CountSnapshot> & { reasons?: CountSnapshot["recount"] };
  for (const reasons of [snapshot.recount, snapshot.reasons]) {
    if (!reasons?.[source]) continue;
    reasons[target] = [...new Set([...reasons[source], ...(reasons[target] ?? [])])];
    delete reasons[source];
  }
  const from = snapshot.ingredients?.find((i) => i.id === source);
  if (from && snapshot.ingredients) {
    const to = snapshot.ingredients.find((i) => i.id === target);
    if (to) {
      to.qtyBase += from.qtyBase;
      to.totalValueCents += from.totalValueCents;
      snapshot.ingredients = snapshot.ingredients.filter((i) => i !== from);
    } else from.id = target;
  }
  return snapshot;
}

const byId = { id: "asc" } as const;
const owner = { select: { restaurantId: true } } as const;
const recipe = { select: { restaurantId: true, menuItemId: true } } as const;
const include = {
  restaurant: { select: { name: true, enabledModules: true, inventoryExcludedCategories: true } },
  stockLevel: true, recipe: { select: { id: true } },
  _count: { select: { productionBatches: true } },
  barcodes: { orderBy: byId },
  supplierInvoiceAliases: { orderBy: byId, include: { supplier: owner } },
  supplierItems: { orderBy: byId, include: { supplier: { select: { restaurantId: true, name: true } } } },
  stockCountItems: { orderBy: byId, include: { count: { select: { status: true, restaurantId: true } } } },
  recipeItems: { orderBy: byId, include: { recipe } },
  modifierRecipeItems: { orderBy: byId, include: { recipe } },
  supplierCreditNoteLines: { orderBy: byId, include: { creditNote: owner } },
  purchaseOrderItems: { orderBy: byId, include: {
    supplierItem: { select: { ingredientId: true, supplierId: true } },
    purchaseOrder: {
      select: { restaurantId: true, supplierId: true, number: true, createdAt: true, supplierInvoiceNumber: true, _count: { select: { invoiceUploads: true } } },
    },
  } },
} satisfies Prisma.IngredientInclude;
type Row = Prisma.IngredientGetPayload<{ include: typeof include }>;

function validate(row: Row) {
  if (!row.active) throw new MergeError("inactive");
  if (row.recipe || row._count.productionBatches) throw new MergeError("prepared");
  const foreign = (r: { restaurantId: string }) => r.restaurantId !== row.restaurantId;
  if ((row.stockLevel && foreign(row.stockLevel)) || row.barcodes.some(foreign)
    || row.supplierItems.some((r) => foreign(r.supplier)) || row.supplierInvoiceAliases.some((r) => foreign(r.supplier))
    || row.stockCountItems.some((r) => foreign(r.count)) || row.recipeItems.some((r) => foreign(r.recipe))
    || row.modifierRecipeItems.some((r) => foreign(r.recipe)) || row.supplierCreditNoteLines.some((r) => foreign(r.creditNote))
    || row.purchaseOrderItems.some((r) => foreign(r.purchaseOrder) || (r.supplierItem &&
      (r.supplierItem.ingredientId !== row.id || r.supplierItem.supplierId !== r.purchaseOrder.supplierId)))) throw new MergeError("ownership");
  if (row.stockCountItems.some((item) => item.count.status === "draft")) throw new MergeError("count");
}

function describe(row: Row) {
  return {
    id: row.id, name: row.name, measureKind: row.measureKind, category: row.category,
    qtyBase: row.stockLevel?.qtyBase ?? 0, totalValueCents: row.stockLevel?.totalValueCents ?? 0,
  };
}

// Consumption clamps each ingredient to zero after applying modifiers.
// When both are used by the same dish, a negative remainder must not
// cancel the other ingredient. Check even multi-select options together.
function checkDeductions(row: Row, other: Row) {
  const shared = new Set([...other.recipeItems, ...other.modifierRecipeItems].map((l) => l.recipeId));
  const remaining = new Map(row.recipeItems.map((l) => [l.recipeId, gross(l)]));
  for (const line of row.modifierRecipeItems) {
    if (line.qtyBase >= 0 || !shared.has(line.recipeId)) continue;
    const qty = (remaining.get(line.recipeId) ?? 0) + gross(line);
    if (qty < 0) throw new MergeError("recipe");
    remaining.set(line.recipeId, qty);
  }
}

function planMerge(a: Row, b: Row, movements: number) {
  if (a.measureKind !== b.measureKind) throw new MergeError("units");
  const excluded = (r: Row) => !!r.category && r.restaurant.inventoryExcludedCategories.includes(r.category);
  if (a.trackInventory !== b.trackInventory || excluded(a) !== excluded(b)) throw new MergeError("tracking");
  const source = describe(a);
  const target = describe(b);
  const result = combinedLevel(source, target);
  checkDeductions(a, b);
  checkDeductions(b, a);
  const recipes = collisions(a.recipeItems, b.recipeItems, (l) => l.recipeId);
  const modifiers = collisions(a.modifierRecipeItems, b.modifierRecipeItems,
    (l) => JSON.stringify([l.recipeId, l.modifierId, l.optLabel]));
  const counts = a.stockCountItems.flatMap((line) => {
    const other = b.stockCountItems.find((r) => r.countId === line.countId);
    return other ? [{ line, other, data: combineCount(line, other) }] : [];
  });
  const prices = a.supplierItems.flatMap((line) => {
    const other = b.supplierItems.find((r) => r.supplierId === line.supplierId);
    if (!other) return [];
    // Price history is per presentation. It cannot be combined across sizes.
    if (other.contentQty !== line.contentQty) throw new MergeError("pack", {
      kind: "pack", supplierName: line.supplier.name, measureKind: a.measureKind,
      source: { label: line.presentationLabel, contentQty: line.contentQty },
      target: { label: other.presentationLabel, contentQty: other.contentQty },
      canViewSuppliers: isModuleEnabled(a.restaurant.enabledModules, "purchasing"),
    });
    return [{ line, other }];
  });
  // purchaseTax.capitalizedInventoryVatByLine groups by purchase + ingredient.
  // Do not change that partition on a common order with VAT.
  const orders = new Set(a.purchaseOrderItems.map((l) => l.purchaseOrderId));
  const shared = new Set(b.purchaseOrderItems.filter((l) => orders.has(l.purchaseOrderId)).map((l) => l.purchaseOrderId));
  const taxable = new Map<string, { number: number; createdAt: string }>();
  for (const line of [...a.purchaseOrderItems, ...b.purchaseOrderItems]) {
    if (!shared.has(line.purchaseOrderId)
      || !(line.taxPct || line.expectedTaxCents || line.nonInventoryReceivedNonDeductibleTaxCents)) continue;
    const { number, createdAt } = line.purchaseOrder;
    taxable.set(line.purchaseOrderId, { number, createdAt: createdAt.toISOString() });
  }
  if (taxable.size) throw new MergeError("tax", {
    kind: "tax", purchases: [...taxable.values()].sort((x, y) => x.number - y.number),
  });

  const lines = [...a.recipeItems, ...a.modifierRecipeItems];
  const invoices = a.purchaseOrderItems.filter(({ purchaseOrder: p }) => p.supplierInvoiceNumber || p._count.invoiceUploads);
  const moved = {
    movements,
    recipes: new Set(lines.map((r) => r.recipeId)).size,
    dishes: new Set(lines.flatMap((r) => r.recipe.menuItemId ? [r.recipe.menuItemId] : [])).size,
    purchases: orders.size,
    invoices: new Set(invoices.map((r) => r.purchaseOrderId)).size,
    credits: a.supplierCreditNoteLines.length,
    counts: a.stockCountItems.length,
    prices: a.supplierItems.length,
    aliases: a.supplierInvoiceAliases.length,
    barcodes: a.barcodes.length,
  };
  const warnings = {
    prices: prices.length > 0 || (a.supplierItems.some((r) => r.preferred) && b.supplierItems.some((r) => r.preferred)),
    recipes: lines.length + b.recipeItems.length + b.modifierRecipeItems.length > 0,
    negative: source.qtyBase < 0 || target.qtyBase < 0,
    category: source.category !== target.category,
    settings: a.reorderPointBase !== null || a.purchaseTaxIvaPct !== null || a.referencePriceCents !== null || !!a.sku || !!a.notes,
  };
  const preview = { source, target, result, location: b.restaurant.name, moved, warnings };
  // Bind the confirmation to this pair and snapshot, including the exact
  // colliding rows, so editing an order/recipe invalidates a pending preview.
  const token = createHash("sha256").update(JSON.stringify([a, b, movements])).digest("hex");
  return { recipes, modifiers, counts, prices, preview: { ...preview, token } };
}
export type MergePreview = ReturnType<typeof planMerge>["preview"];

async function applyPlan(tx: Tx, a: Row, b: Row, plan: ReturnType<typeof planMerge>) {
  const where = { ingredientId: a.id };
  const data = { ingredientId: b.id };
  for (const { line, other, qtyBase } of plan.recipes) {
    await tx.recipeItem.update({ where: { id: other.id }, data: { qtyBase } });
    await tx.recipeItem.delete({ where: { id: line.id } });
  }
  for (const { line, other, qtyBase } of plan.modifiers) {
    if (qtyBase) await tx.modifierRecipeItem.update({ where: { id: other.id }, data: { qtyBase } });
    else await tx.modifierRecipeItem.delete({ where: { id: other.id } });
    await tx.modifierRecipeItem.delete({ where: { id: line.id } });
  }
  if (a.stockCountItems.length) {
    const closed = await tx.stockCount.findMany({
      where: { restaurantId: a.restaurantId, status: "closed", items: { some: where },
        recountSnapshot: { not: Prisma.AnyNull } },
      select: { id: true, recountSnapshot: true }, orderBy: byId,
    });
    for (const { id, recountSnapshot } of closed) {
      await tx.stockCount.update({ where: { id }, data: { recountSnapshot: combineRecount(recountSnapshot, a.id, b.id) } });
    }
  }
  for (const c of plan.counts) {
    await tx.stockCountItem.update({ where: { id: c.other.id }, data: c.data });
    await tx.stockCountItem.delete({ where: { id: c.line.id } });
  }
  await tx.recipeItem.updateMany({ where, data });
  await tx.modifierRecipeItem.updateMany({ where, data });
  await tx.stockCountItem.updateMany({ where, data });

  const preferred = b.supplierItems.find((p) => p.preferred) ?? a.supplierItems.find((p) => p.preferred);
  for (const { line, other } of plan.prices) {
    const link = { where: { supplierItemId: line.id }, data: { supplierItemId: other.id } };
    await tx.purchaseOrderItem.updateMany(link);
    await tx.supplierPriceHistory.updateMany(link);
    await tx.supplierIngredient.update({ where: { id: other.id }, data: {
      preferred: preferred?.supplierId === other.supplierId,
      lastPriceCents: other.lastPriceCents ?? line.lastPriceCents,
      supplierSku: other.supplierSku ?? line.supplierSku,
    } });
    await tx.supplierIngredient.delete({ where: { id: line.id } });
  }
  if (b.supplierItems.some((p) => p.preferred)) {
    await tx.supplierIngredient.updateMany({ where: { ...where, preferred: true }, data: { preferred: false } });
  }
  await tx.supplierIngredient.updateMany({ where, data });
  await tx.purchaseOrderItem.updateMany({ where, data });
  await tx.supplierCreditNoteLine.updateMany({ where, data });
  // Both keys are already unique across ingredients (supplier + text,
  // restaurant + barcode). Repoint first, delete A, then promote its
  // primary if B has none. Never unset A.barcode: its trigger removes it.
  await tx.supplierInvoiceAlias.updateMany({ where, data });
  await tx.ingredientBarcode.updateMany({ where, data });
  const moved = await tx.stockMovement.updateManyAndReturn({ where, data, select: { id: true } });
  if (a.stockLevel) {
    if (b.stockLevel) {
      await tx.stockLevel.update({ where: data, data: plan.preview.result });
      await tx.stockLevel.delete({ where });
    } else {
      await tx.stockLevel.update({ where, data });
    }
  }
  await tx.ingredient.delete({ where: { id: a.id } });
  return moved;
}

async function transact(tx: Tx, { restaurantId, sourceId, targetId, confirm }: Args) {
  if (sourceId === targetId) throw new MergeError("same");
  // READ COMMITTED: the read AFTER waiting sees the winning transaction.
  // 1. Same merchant lock as sales, counts, receipts, recipes and #709.
  // 2. Both ingredients in id order (also fences inserts via FK).
  // 3. Supplier listings by id before their dependent orders/price history.
  // 4. Dependents in applyPlan order. Never acquire a payable, order header
  //    or accounting lock here. Retries restart the entire transaction.
  await lockStock(tx, restaurantId);
  const ids = [sourceId, targetId].sort();
  await tx.$queryRaw`SELECT id FROM "Ingredient" WHERE "restaurantId" = ${restaurantId}
    AND id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT si.id FROM "SupplierIngredient" si JOIN "Ingredient" i ON si."ingredientId" = i.id
    WHERE i."restaurantId" = ${restaurantId} AND i.id IN (${Prisma.join(ids)}) ORDER BY si.id FOR UPDATE OF si`;
  const rows = await tx.ingredient.findMany({ where: { restaurantId, id: { in: ids } }, include });
  const a = rows.find((r) => r.id === sourceId);
  const b = rows.find((r) => r.id === targetId);
  if (!b) throw new MergeError("missing");
  if (!a) {
    if (confirm && mergeEvents(b.mergeHistory).some((e) => e.sourceId === sourceId && e.targetId === targetId && e.token === confirm.token)) {
      return { ok: true, replay: true } as const;
    }
    throw new MergeError("missing");
  }
  validate(a);
  validate(b);
  const movements = await tx.stockMovement.groupBy({
    by: ["restaurantId", "ingredientId"], where: { ingredientId: { in: ids } }, _count: { _all: true },
    _sum: { qtyBase: true, valueCents: true },
  });
  const listings = a.supplierItems.map((line) => line.id);
  if (movements.some((r) => r.restaurantId !== restaurantId) || (listings.length && (
    await tx.purchaseOrderItem.count({ where: { supplierItemId: { in: listings }, ingredientId: { not: sourceId } } })
    || await tx.supplierPriceHistory.count({ where: { supplierItemId: { in: listings }, purchaseOrder: { restaurantId: { not: restaurantId } } } })
  ))) throw new MergeError("ownership");
  for (const row of rows) {
    const sum = movements.find((r) => r.ingredientId === row.id)?._sum;
    const qtyDiffBase = (row.stockLevel?.qtyBase ?? 0) - (sum?.qtyBase ?? 0);
    const valueDiffCents = (row.stockLevel?.totalValueCents ?? 0) - (sum?.valueCents ?? 0);
    if (qtyDiffBase || valueDiffCents) throw new MergeError("ledger", {
      kind: "ledger", name: row.name, measureKind: row.measureKind, qtyDiffBase, valueDiffCents,
    });
  }
  const plan = planMerge(a, b, movements.find((r) => r.ingredientId === sourceId)?._count._all ?? 0);
  const { preview } = plan;
  if (!confirm) return { preview };
  if (confirm.token !== preview.token) throw new MergeError("stale");
  const user = await tx.user.findUnique({ where: { id: confirm.userId }, select: { id: true, role: true, name: true, email: true } });
  if (!user) throw new MergeError("actor");
  const event = { sourceId, sourceName: a.name, targetId, targetName: b.name,
    at: new Date().toISOString(), actor: user.name || user.id, token: preview.token };
  const moved = await applyPlan(tx, a, b, plan);
  // A → B → C: rows first recorded on A keep that name. Store each id
  // only once, never infer ownership from timestamps or overwrite notes.
  const earlier = mergeEvents(a.mergeHistory);
  const attributed = new Set(earlier.flatMap((e) => e.movementIds ?? []));
  const movementIds = moved.map((m) => m.id).filter((id) => !attributed.has(id));
  await tx.ingredient.update({ where: { id: targetId }, data: {
    mergeHistory: [{ ...event, movementIds }, ...mergeEvents(b.mergeHistory), ...earlier],
    barcode: b.barcode ?? a.barcode,
    referencePriceCents: b.referencePriceCents ?? a.referencePriceCents,
    sku: b.sku ?? a.sku,
    notes: b.notes ?? a.notes,
    ...(b.reorderPointBase == null && a.reorderPointBase != null
      ? { reorderPointBase: a.reorderPointBase, reorderQtyBase: a.reorderQtyBase } : {}),
    ...(b.purchaseTaxIvaPct == null && a.purchaseTaxIvaPct != null
      ? { purchaseTaxIvaPct: a.purchaseTaxIvaPct, purchaseTaxInc: a.purchaseTaxInc } : {}),
  } });
  await recordAuditEvent({
    restaurantId, kind: "ingredient.merge", target: { type: "ingredient", id: targetId },
    actor: { userId: user.id, role: user.role, email: user.email },
    summary: confirm.summary(a.name, b.name),
    diff: {
      before: {
        source: { ...preview.source, sku: a.sku, notes: a.notes,
          reorderPointBase: a.reorderPointBase, reorderQtyBase: a.reorderQtyBase,
          referencePriceCents: a.referencePriceCents, purchaseTaxIvaPct: a.purchaseTaxIvaPct, purchaseTaxInc: a.purchaseTaxInc },
        target: preview.target, counts: plan.counts, recipes: plan.recipes, modifiers: plan.modifiers,
        prices: plan.prices.map(({ line, other }) => ({ removedId: line.id, keptId: other.id, priceCents: line.lastPriceCents,
          supplierSku: line.supplierSku, presentationLabel: line.presentationLabel })),
      },
      after: { ...event, ...preview.result, moved: preview.moved },
    },
  }, tx);
  return { ok: true, replay: false, preview } as const;
}

export function mergeIngredient(args: Args) {
  return runExpenseTx(() => db.$transaction((tx) => transact(tx, args), {
    ...EXPENSE_TX_OPTS, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  }));
}
