import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { GET as catalog, POST as createIngredient } from "../src/app/api/operator/ingredients/route";
import { PATCH as editIngredient } from "../src/app/api/operator/ingredients/[id]/route";
import { POST } from "../src/app/api/operator/ingredients/[id]/merge/route";
import { PATCH as editPrice } from "../src/app/api/operator/supplier-items/[id]/route";
import { POST as returnCredit } from "../src/app/api/operator/supplier-credit-notes/route";
import { POST as openCount } from "../src/app/api/operator/stock/counts/route";
import { loadInvoiceMatchContext } from "../src/lib/erp/invoiceMatchContext";
import { matchInvoice, normalizeInvoiceAlias } from "../src/lib/erp/invoiceMatch";
import { ingredientCreationGuard } from "../src/lib/erp/ingredientCreationGuard";
import { loadCostContext } from "../src/lib/erp/recipeData";
import { costRecipeItems } from "../src/lib/erp/recipes";
import { readLedgerInSnapshot } from "../src/lib/erp/movementLedger";
import { consumeOrderStock } from "../src/lib/erp/consumption";
import { receivePurchaseOrder } from "../src/lib/erp/purchasing";
import { applyStockMovement } from "../src/lib/erp/stock";
import { parseRecountPlan } from "../src/lib/erp/recountPlan";
import { mergeIngredient } from "../src/lib/erp/ingredientMerge";
import type { PurchaseInvoiceExtraction } from "../src/lib/anthropic";
import { type Ingredient, Prisma } from "@prisma/client";

const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(url.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(url.pathname)) {
  throw new Error("Isolated local database required");
}
const scope = vi.hoisted(() => ({ id: "", role: "operator", userId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (h: unknown) => h }));
vi.mock("../src/lib/activeRestaurant", () => ({ getActiveRestaurantId: async () => scope.id }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: scope.role, id: scope.userId } }) }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (_: string, v: { source: string; target: string }) => [v.source, v.target].join(" → ") }));

const tenants: string[] = [];
let a: Ingredient, b: Ingredient, supplierId: string;
async function tenant() {
  const r = await db.restaurant.create({ data: { name: "Café La Huerta", slug: randomUUID(), enabledModules: ["inventory", "purchasing", "recipes"] } });
  tenants.push(r.id);
  return r.id;
}
const ingredient = (name: string, data: Partial<Prisma.IngredientUncheckedCreateInput> = {}) =>
  db.ingredient.create({ data: { name, measureKind: "volume", restaurantId: scope.id, ...data } });
const stock = (ingredientId: string, qtyBase: number, totalCostCents: number) => db.$transaction((tx) =>
  applyStockMovement(tx, { restaurantId: scope.id, ingredientId, qtyBase, totalCostCents, kind: "purchase_in" }));
async function dish() {
  const restaurantId = scope.id;
  const category = await db.category.create({ data: { restaurantId, label: "Bebidas", slug: randomUUID() } });
  const item = await db.menuItem.create({ data: { restaurantId, categoryId: category.id, name: "Latte de avellana", priceCents: 1150000 } });
  return db.recipe.create({ data: { restaurantId, menuItemId: item.id } });
}
const listing = (ingredientId: string, contentQty = 750, price = 3600000) => db.supplierIngredient.create({
  data: { supplierId, ingredientId, contentQty, presentationLabel: "Botella", lastPriceCents: price, preferred: true },
});
const request = (body: unknown) => new Request("http://localhost/api/operator/ingredients", { method: "POST", body: JSON.stringify(body) });
async function post(sourceId: string, targetId: string, token?: string) {
  const response = await POST(request(token ? { action: "confirm", targetId, irreversible: true, token }
    : { action: "preview", targetId }), { params: Promise.resolve({ id: sourceId }) });
  return { status: response.status, ...await response.json() };
}
async function review(from = a.id, to = b.id) {
  const response = await post(from, to);
  expect(response.status).toBe(200);
  return response.preview.token as string;
}
const execute = (token: string) => post(a.id, b.id, token);

beforeEach(async () => {
  scope.role = "operator";
  scope.id = await tenant();
  scope.userId = (await db.user.create({ data: { restaurantId: scope.id, name: "Lina", email: randomUUID() + "@example.test", role: "operator", passwordHash: "unused" } })).id;
  supplierId = (await db.supplier.create({ data: { restaurantId: scope.id, name: "Cafés del Huila", taxId: "900112233" } })).id;
  a = await ingredient("Syrope Avellana 750 ml", { barcode: "7701234567890", reorderPointBase: 1000 });
  b = await ingredient("Sirope de avellana", { barcode: "7701234567891" });
});
afterAll(async () => {
  const where = { restaurantId: { in: tenants } };
  await db.order.deleteMany({ where });
  await db.supplierCreditNote.deleteMany({ where });
  await db.productionBatch.deleteMany({ where });
  await db.purchaseOrder.deleteMany({ where });
  await db.recipe.deleteMany({ where });
  await db.auditEvent.deleteMany({ where });
  await db.user.deleteMany({ where });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("ingredient merge in PostgreSQL", () => {
  it("flags new foreign keys that need a merge rule", () => {
    const refs = Prisma.dmmf.datamodel.models.flatMap((model) =>
      model.fields.filter((field) => field.kind === "object" && field.type === "Ingredient"
        && field.relationFromFields?.length).map((f) => model.name + "." + f.relationFromFields!.join(",")));
    expect(refs.sort()).toEqual([
      "IngredientBarcode.ingredientId", "ModifierRecipeItem.ingredientId", "ProductionBatch.outputIngredientId",
      "PurchaseOrderItem.ingredientId", "Recipe.outputIngredientId", "RecipeItem.ingredientId", "StockCountItem.ingredientId",
      "StockLevel.ingredientId", "StockMovement.ingredientId", "SupplierCreditNoteLine.ingredientId",
      "SupplierIngredient.ingredientId", "SupplierInvoiceAlias.ingredientId",
    ].sort());
  });

  it("consolidates every relation in one location, preserving receipts, costs, aliases and ledger", async () => {
    const restaurantId = scope.id;
    const shared = await dish();
    const separate = await dish();
    const output = await ingredient("Base latte");
    const sub = await db.recipe.create({ data: { restaurantId, outputIngredientId: output.id, outputQtyBase: 1000 } });
    const session = await db.stockCount.create({ data: { restaurantId, status: "closed", closedAt: new Date() } });
    const purchase = await db.purchaseOrder.create({ data: { restaurantId, supplierId, status: "received", number: 7, supplierInvoiceNumber: "AC-572", retefuenteCents: 270000 } });
    const retention = await db.purchaseOrderRetention.create({ data: {
      restaurantId, purchaseOrderId: purchase.id, kind: "retefuente", name: "Compras", rateBps: 250,
      accountCode: "236505", base: "subtotal", baseCents: 10800000, amountCents: 270000,
    } });
    const credit = await db.supplierCreditNote.create({ data: { restaurantId, supplierId, number: "NC-10", date: new Date(), totalCents: 120000, kind: "return" } });
    const left = await listing(a.id, 750, 3300000);
    const right = await listing(b.id);
    for (const [i, row] of [a, b].entries()) {
      const ingredientId = row.id;
      const qty = (i + 1) * 750;
      const supplierItemId = i ? right.id : left.id;
      const orderLine = await db.purchaseOrderItem.create({ data: { ingredientId, supplierItemId, purchaseOrderId: purchase.id,
        qtyOrderedBase: qty, receivedQtyBase: qty, expectedCostCents: qty * 4800, receivedCostCents: qty * 4800 } });
      await db.supplierCreditNoteLine.create({ data: { ingredientId, creditNoteId: credit.id, purchaseOrderItemId: orderLine.id,
        qtyBase: 10, valueCents: 60000, costCents: 60000 } });
      await db.$transaction((tx) => applyStockMovement(tx, { restaurantId, ingredientId, kind: "purchase_in",
        qtyBase: qty, totalCostCents: qty * 4800, purchaseOrderId: purchase.id }));
      await db.recipeItem.create({ data: { recipeId: shared.id, ingredientId, qtyBase: 10 + i } });
      await db.modifierRecipeItem.create({ data: { recipeId: shared.id, ingredientId, qtyBase: 5 + i, optLabel: "Extra", modifierId: "jarabe" } });
      await db.stockCountItem.create({ data: { countId: session.id, ingredientId, expectedQty: qty, countedQty: qty,
        preliminaryQty: qty, preliminaryParts: [qty], finalExpectedQty: qty, countedParts: [500, qty - 500] } });
      await db.supplierPriceHistory.create({ data: { supplierItemId, source: "manual", priceCents: 3300000 + 300000 * i } });
      const text = "JARABE AV " + i;
      await db.supplierInvoiceAlias.create({ data: { supplierId, ingredientId, sourceDescription: text, normalizedDescription: normalizeInvoiceAlias(text) } });
    }
    await db.recipeItem.createMany({ data: [separate, sub].map((r) => ({ recipeId: r.id, ingredientId: a.id, qtyBase: 25 })) });
    await db.ingredientBarcode.create({ data: { restaurantId, ingredientId: a.id, barcode: "7701234567892" } });
    const costs = async () => {
      const { ctx } = await loadCostContext(restaurantId);
      return Promise.all([shared, separate, sub].map(async (r) => costRecipeItems(ctx, await db.recipeItem.findMany({ where: { recipeId: r.id } })).costCents));
    };
    const oldCosts = await costs();
    const purchaseRows = await db.purchaseOrderItem.findMany({ where: { purchaseOrderId: purchase.id }, orderBy: { id: "asc" } });
    const movements = await db.stockMovement.findMany({ where: { restaurantId }, orderBy: { id: "asc" } });
    const { preview } = await post(a.id, b.id);
    expect(preview.moved).toEqual({ movements: 1, recipes: 3, dishes: 2, purchases: 1, invoices: 1, credits: 1, counts: 1, prices: 1, aliases: 1, barcodes: 2 });
    expect(preview.result).toEqual({ qtyBase: 2250, totalValueCents: 10800000 });
    expect(await execute(preview.token)).toMatchObject({ status: 200, replay: false });
    expect(await execute(preview.token)).toMatchObject({ status: 200, replay: true });
    expect(await db.ingredient.findUnique({ where: { id: a.id } })).toBeNull();
    expect(await db.ingredient.findUnique({ where: { id: b.id } })).toMatchObject({ barcode: b.barcode, reorderPointBase: 1000 });
    const where = { ingredientId: b.id };
    expect(await db.stockLevel.findMany({ where: { restaurantId } })).toMatchObject([preview.result]);
    expect(await db.stockMovement.findMany({ where: { restaurantId }, orderBy: { id: "asc" } })).toEqual(movements.map((r) => ({
      ...r, ...where, mergedFromIngredientId: r.ingredientId === a.id ? a.id : null,
    })));
    const ledger = await readLedgerInSnapshot(db, { restaurantId, ingredientId: b.id });
    expect(ledger).toMatchObject({ ingredient: { qtyBase: 2250, merges: [{ actor: "Lina", sourceName: a.name }] },
      movements: [{ balanceAfterBase: 2250 }, { balanceAfterBase: 750 }] });
    if (!ledger || ledger === "invalid_cursor") throw new Error("Missing ledger");
    expect(ledger.movements.map((m) => m.originName)).toEqual([undefined, a.name]);
    expect(await db.recipeItem.findMany({ where: { recipeId: shared.id } })).toMatchObject([{ ...where, qtyBase: 21 }]);
    expect(await db.modifierRecipeItem.findMany({ where })).toMatchObject([{ qtyBase: 11 }]);
    expect(await costs()).toEqual(oldCosts);
    expect(await db.purchaseOrderRetention.findMany({ where: { purchaseOrderId: purchase.id } })).toEqual([retention]);
    expect(await db.purchaseOrderItem.findMany({ where: { purchaseOrderId: purchase.id }, orderBy: { id: "asc" } }))
      .toEqual(purchaseRows.map((r) => ({ ...r, ...where, supplierItemId: right.id })));
    expect(await db.supplierCreditNoteLine.findMany({ where })).toMatchObject([{ costCents: 60000 }, { costCents: 60000 }]);
    expect(await db.stockCountItem.findMany({ where })).toMatchObject([{ expectedQty: 2250, countedQty: 2250, countedParts: [500, 250, 500, 1000],
      preliminaryQty: 2250, preliminaryParts: [750, 1500], finalExpectedQty: 2250 }]);
    expect(await db.supplierIngredient.findMany({ where })).toMatchObject([{ id: right.id, preferred: true, lastPriceCents: 3600000 }]);
    expect(await db.supplierPriceHistory.findMany({ where: { supplierItemId: right.id }, orderBy: { priceCents: "asc" } }))
      .toMatchObject([{ priceCents: 3300000 }, { priceCents: 3600000 }]);
    expect(await db.ingredientBarcode.findMany({ where, orderBy: { barcode: "asc" } })).toMatchObject([{ barcode: a.barcode }, { barcode: b.barcode }, { barcode: "7701234567892" }]);
    expect(await db.supplierInvoiceAlias.count({ where })).toBe(2);
    const descriptions = [a.name, "JARABE AV 0", "JARABE AV 1"];
    const ctx = await loadInvoiceMatchContext(restaurantId, descriptions);
    const invoice = { supplierNit: "900112233", lines: descriptions.map((description) => ({ description, quantity: 1, confidence: 1 })) } as PurchaseInvoiceExtraction;
    const result = matchInvoice(invoice, ctx);
    for (const line of result.lines) expect(line).toMatchObject({ matchSource: "alias", ingredient: { kind: "matched", ingredient: { id: b.id } } });
    expect(await db.$transaction(async (tx) => (await ingredientCreationGuard(tx, restaurantId)).unconfirmed([a.name]))).toEqual(expect.arrayContaining([expect.objectContaining({ id: b.id })]));
    expect(await db.auditEvent.findMany({ where: { restaurantId } })).toMatchObject([{ actorUserId: scope.userId, kind: "ingredient.merge",
      diff: { after: { sourceId: a.id, targetId: b.id, sourceName: a.name, targetName: b.name, moved: preview.moved } } }]);
    expect(await db.journalEntry.count({ where: { restaurantId } })).toBe(0);
  });

  it.each([
    [0, 0, 0, 0], [100, 0, 100, 0], [100, 501, 200, 1000],
    [500, 1250, -100, -250], [-50, -125, -100, -250], [-50, -125, 50, 125],
  ])("preserves exact signed stock and cents %i/%i plus %i/%i", async (qa, va, qb, vb) => {
    for (const [row, qtyBase, valueCents] of [[a, qa, va], [b, qb, vb]] as const) {
      const key = { ingredientId: row.id, restaurantId: scope.id, qtyBase };
      await db.stockLevel.create({ data: { ...key, totalValueCents: valueCents } });
      if (qtyBase) await db.stockMovement.create({ data: { ...key, valueCents, kind: "count_adjust" } });
    }
    const result = await execute(await review());
    expect(result.preview.result).toEqual({ qtyBase: qa + qb, totalValueCents: va + vb });
    expect(await db.stockLevel.findMany({ where: { restaurantId: scope.id } })).toMatchObject([{ ingredientId: b.id, ...result.preview.result }]);
  });

  it("keeps mergeHistory out of catalog, creation and PATCH responses", async () => {
    const created = await createIngredient(request({ name: "Pimienta negra", measureKind: "mass" }));
    expect(created.status).toBe(201);
    expect.soft((await created.json()).ingredient).not.toHaveProperty("mergeHistory");
    expect((await execute(await review())).ok).toBe(true);
    const list = await catalog(new Request("http://localhost/api/operator/ingredients"));
    expect(list.status).toBe(200);
    const { ingredients } = await list.json();
    expect(ingredients).toHaveLength(2);
    for (const row of ingredients) expect.soft(row).not.toHaveProperty("mergeHistory");
    const patched = await editIngredient(request({ notes: "Bar" }), { params: Promise.resolve({ id: b.id }) });
    expect(patched.status).toBe(200);
    const { ingredient: saved } = await patched.json();
    expect(saved).toMatchObject({ id: b.id, notes: "Bar" });
    expect(saved).not.toHaveProperty("mergeHistory");
  });

  it("keeps a constant-size event and paginated origins after 50,000 movements and a chained merge", async () => {
    const restaurantId = scope.id;
    // Same length ids and names for the zero-movement control and the large merge.
    const left = await ingredient("Syrope Caramelo 750 ml");
    const right = await ingredient("Sirope de caramelo");
    const c = await ingredient("Jarabe de avellana");
    const historySize = async (id: string) => {
      const row = await db.ingredient.findUniqueOrThrow({ where: { id }, select: { mergeHistory: true } });
      return Buffer.byteLength(JSON.stringify(row.mergeHistory));
    };
    expect((await post(left.id, right.id, await review(left.id, right.id))).ok).toBe(true);
    const emptyBytes = await historySize(right.id);
    await db.ingredient.createMany({ data: Array.from({ length: 716 }, (_, i) => ({
      restaurantId, name: "Especia " + i, measureKind: "mass" as const,
    })) });
    const size = 50_000;
    await db.$executeRaw`INSERT INTO "StockMovement"
      (id, "restaurantId", "ingredientId", kind, "qtyBase", "valueCents", "createdAt")
      SELECT ${a.id} || '_' || lpad(n::text, 5, '0'), ${restaurantId}, ${a.id}, 'purchase_in', 1, 4800,
        TIMESTAMP '2020-01-01' + n * INTERVAL '1 millisecond'
      FROM generate_series(1, ${size}::int) AS n`;
    await db.stockLevel.create({ data: { restaurantId, ingredientId: a.id, qtyBase: size, totalValueCents: size * 4800 } });
    await stock(b.id, 2, 9600);
    await stock(c.id, 3, 14400);
    const payload = async () => {
      const list = await catalog(new Request("http://localhost/api/operator/ingredients"));
      const patch = await editIngredient(request({ notes: null }), { params: Promise.resolve({ id: b.id }) });
      expect([list.status, patch.status]).toEqual([200, 200]);
      const text = await list.text();
      return { rows: JSON.parse(text).ingredients.length, listBytes: Buffer.byteLength(text), patchBytes: Buffer.byteLength(await patch.text()) };
    };
    const before = await payload();
    const start = performance.now();
    const token = await review();
    const reviewed = performance.now();
    const result = await execute(token);
    const finished = performance.now();
    expect(result).toMatchObject({ ok: true, preview: { moved: { movements: size } } });
    const after = await payload();
    const mergedBytes = await historySize(b.id);
    console.info("MERGE_50000", JSON.stringify({ before, after, emptyBytes, mergedBytes,
      previewMs: Math.round(reviewed - start), confirmMs: Math.round(finished - reviewed) }));
    expect([before.rows, after.rows]).toEqual([720, 719]);
    expect.soft(mergedBytes).toBe(emptyBytes);
    expect.soft(after.listBytes).toBeLessThan(before.listBytes);
    expect.soft(after.patchBytes).toBe(before.patchBytes);
    const checkPages = async (ingredientId: string, firstNames: (string | undefined)[]) => {
      const page = async (cursor?: string) => {
        const data = await readLedgerInSnapshot(db, { restaurantId, ingredientId, cursor });
        if (!data || data === "invalid_cursor") throw new Error("Missing ledger page");
        return data;
      };
      const first = await page();
      expect(first.movements).toHaveLength(30);
      expect(first.movements.map((m) => m.originName)).toEqual([...firstNames, ...Array(30 - firstNames.length).fill(a.name)]);
      expect(first.nextCursor).toBeTruthy();
      const second = await page(first.nextCursor);
      expect(second.movements).toHaveLength(30);
      expect(second.movements.every((m) => m.originName === a.name)).toBe(true);
      const tail = await page(a.id + "_00021");
      expect(tail.nextCursor).toBeUndefined();
      expect(tail.movements).toHaveLength(20);
      expect(tail.movements.every((m, i) => m.originName === a.name && m.balanceAfterBase === 20 - i)).toBe(true);
    };
    await checkPages(b.id, [undefined]);
    expect((await post(b.id, c.id, await review(b.id, c.id))).ok).toBe(true);
    await checkPages(c.id, [undefined, b.name]);
    const counts = await db.stockMovement.groupBy({ by: ["mergedFromIngredientId"],
      where: { restaurantId, ingredientId: c.id }, _count: { _all: true } });
    expect(counts.map((g) => [g.mergedFromIngredientId, g._count._all])).toEqual(
      expect.arrayContaining([[a.id, size], [b.id, 1], [null, 1]]));
  }, 60_000);

  it("warns about reclassification with both categories and keeps the destination category", async () => {
    const setCategory = (id: string, category: string) => db.ingredient.update({ where: { id }, data: { category } });
    expect((await post(a.id, b.id)).preview.warnings.category).toBe(false);
    await setCategory(a.id, "Repostería");
    const first = await post(a.id, b.id);
    expect(first.preview).toMatchObject({ warnings: { category: true }, source: { category: "Repostería" }, target: { category: null } });
    await setCategory(b.id, "Bebidas");
    expect(await execute(first.preview.token)).toMatchObject({ status: 409, error: "stale" });
    const { preview } = await post(a.id, b.id);
    expect(preview).toMatchObject({ warnings: { category: true }, source: { category: "Repostería" }, target: { category: "Bebidas" } });
    expect((await execute(preview.token)).ok).toBe(true);
    expect((await db.ingredient.findUniqueOrThrow({ where: { id: b.id } })).category).toBe("Bebidas");
  });

  it("combines closed recount stock and reasons without losing unrelated entries", async () => {
    const c = await ingredient("Salsa de mora");
    const entry = (id: string, qtyBase: number) => ({ id, qtyBase, totalValueCents: qtyBase * 4800,
      trackInventory: true, measureKind: "volume" });
    const closed = async (ids: string[], recountSnapshot: Prisma.InputJsonObject) => db.stockCount.create({
      data: { restaurantId: scope.id, status: "closed", closedAt: new Date(), recountStartedAt: new Date(),
        items: { create: ids.map((ingredientId) => ({ ingredientId, expectedQty: 100, countedQty: 100 })) },
        recountSnapshot },
    });
    const shared = await closed([a.id, b.id, c.id], {
      movementCount: 5, full: false, ingredients: [entry(a.id, 750), entry(b.id, 200), entry(c.id, 250)],
      recount: { [a.id]: ["difference", "moved"], [b.id]: ["moved"], [c.id]: ["uncounted"] },
    });
    const single = await closed([a.id], { ingredients: [entry(a.id, 600)], recount: { [a.id]: ["moved"] }, full: true });
    const legacy = await closed([a.id], { reasons: { [a.id]: ["difference"] } });
    expect((await execute(await review())).ok).toBe(true);
    const read = async (id: string) => (await db.stockCount.findUniqueOrThrow({ where: { id } })).recountSnapshot;
    const snapshot = await read(shared.id);
    expect(snapshot).toMatchObject({ movementCount: 5, ingredients: [entry(b.id, 950), entry(c.id, 250)] });
    expect(parseRecountPlan(snapshot)).toEqual({ full: false, reasons: { [b.id]: ["difference", "moved"], [c.id]: ["uncounted"] } });
    expect(await read(single.id)).toEqual({ ingredients: [entry(b.id, 600)], recount: { [b.id]: ["moved"] }, full: true });
    expect(await read(legacy.id)).toEqual({ reasons: { [b.id]: ["difference"] } });
  });

  it("keeps former identities through a second merge, promotes the primary and honors supplier decisions", async () => {
    const c = await ingredient("Jarabe de nuez");
    const d = await ingredient("Concentrado de nuez");
    await listing(a.id);
    await stock(a.id, 100, 800);
    await stock(b.id, 200, 1600);
    await stock(c.id, 300, 2400);
    expect((await execute(await review())).ok).toBe(true);
    expect((await post(b.id, c.id, await review(b.id, c.id))).ok).toBe(true);
    const survivor = await db.ingredient.findFirstOrThrow({ where: { restaurantId: scope.id,
      mergeHistory: { array_contains: [{ sourceId: a.id }] } }, include: { supplierItems: true, stockLevel: true, barcodes: true } });
    expect(survivor).toMatchObject({ id: c.id, barcode: b.barcode, supplierItems: [{ preferred: true }], stockLevel: { qtyBase: 600 } });
    const ledger = await readLedgerInSnapshot(db, { restaurantId: scope.id, ingredientId: c.id });
    if (!ledger || ledger === "invalid_cursor") throw new Error("Missing ledger");
    expect(ledger.movements.map((m) => [m.qtyBase, m.originName])).toEqual([[300, undefined], [200, b.name], [100, a.name]]);
    expect(survivor.barcodes).toHaveLength(2);
    const invoice = { supplierNit: "900112233", lines: [{ description: a.name, quantity: 1, confidence: 1 }] } as PurchaseInvoiceExtraction;
    const matched = async () => matchInvoice(invoice, await loadInvoiceMatchContext(scope.id, [a.name])).lines[0];
    expect(await matched()).toMatchObject({ matchSource: "alias", ingredient: { ingredient: { id: c.id } } });
    await db.supplierInvoiceAlias.create({ data: { supplierId, ingredientId: d.id, sourceDescription: a.name, normalizedDescription: normalizeInvoiceAlias(a.name) } });
    expect(await matched()).toMatchObject({ matchSource: "alias", ingredient: { ingredient: { id: d.id } } });
    await expect(db.ingredientBarcode.create({ data: { restaurantId: scope.id, ingredientId: d.id, barcode: a.barcode! } })).rejects.toMatchObject({ code: "P2002" });
    await expect(db.supplierInvoiceAlias.create({ data: { supplierId, ingredientId: c.id, sourceDescription: a.name,
      normalizedDescription: normalizeInvoiceAlias(a.name) } })).rejects.toMatchObject({ code: "P2002" });
  });

  it.each(["same", "units", "tracking", "excluded", "prepared", "inactive", "count", "missing", "recipe", "pack", "tax", "ownership", "ledger", "limit", "valuation"])("rejects %s before writing", async (code) => {
    const restaurantId = scope.id;
    let id = b.id;
    const update = (data: Prisma.IngredientUpdateInput) => db.ingredient.update({ where: { id }, data });
    switch (code) {
      case "same": id = a.id; break;
      case "units": await update({ measureKind: "count" }); break;
      case "tracking": await update({ trackInventory: false }); break;
      case "excluded":
        await db.restaurant.update({ where: { id: restaurantId }, data: { inventoryExcludedCategories: ["Servicios"] } });
        await update({ category: "Servicios" }); break;
      case "prepared": await db.recipe.create({ data: { restaurantId, outputIngredientId: b.id, outputQtyBase: 750 } }); break;
      case "inactive": await update({ active: false }); break;
      case "count": await db.stockCount.create({ data: { restaurantId, items: { create: { ingredientId: b.id, expectedQty: 0 } } } }); break;
      case "missing": id = (await ingredient("Ajeno", { restaurantId: await tenant() })).id; break;
      case "ownership": await db.stockMovement.create({ data: { restaurantId: await tenant(), ingredientId: a.id, qtyBase: 1, valueCents: 0, kind: "adjust_in" } }); break;
      case "recipe": {
        const recipeId = (await dish()).id;
        await db.recipeItem.createMany({ data: [a,b].map((r, i) => ({ recipeId, ingredientId: r.id, qtyBase: 10, wastePct: i })) }); break;
      }
      case "pack": await listing(a.id); await listing(b.id, 500); break;
      case "tax":
        for (const number of [1, 2, 3]) {
          await db.purchaseOrder.create({ data: { restaurantId, supplierId, number,
            createdAt: new Date("2026-11-12T16:00:00Z"),
            items: { create: [a,b].map((r, index) => ({ ingredientId: r.id, qtyOrderedBase: 100,
              expectedCostCents: 5000, taxPct: number === 3 || index > number - 1 ? 0 : 19 })) } } });
        }
        break;
      case "ledger":
        await stock(b.id, 500, 480000);
        await db.stockLevel.update({ where: { ingredientId: b.id }, data: { qtyBase: 499, totalValueCents: 479040 } });
        break;
      case "limit": await stock(a.id, 100, 1500000000); await stock(b.id, 100, 1500000000); break;
      case "valuation": await stock(a.id, 100, 1000); await db.$transaction((tx) => applyStockMovement(tx, {
        restaurantId, ingredientId: b.id, kind: "adjust_out", qtyBase: 100 })); break;
    }
    const response = await post(a.id, id);
    expect(response).toMatchObject({ status: code === "missing" ? 404 : 409, error: code === "excluded" ? "tracking" : code });
    if (code === "ledger") expect(response.details).toEqual({ kind: code, name: b.name,
      measureKind: "volume", qtyDiffBase: -1, valueDiffCents: -960 });
    if (code === "pack") expect(response.details).toEqual({ kind: code, supplierName: "Cafés del Huila",
      measureKind: "volume", canViewSuppliers: true, source: { label: "Botella", contentQty: 750 },
      target: { label: "Botella", contentQty: 500 } });
    if (code === "tax") expect(response.details).toEqual({ kind: code,
      purchases: [1, 2].map((number) => ({ number, createdAt: "2026-11-12T16:00:00.000Z" })) });
    if (code === "ownership" || code === "missing") expect(response.details).toBeUndefined();
    expect(await db.ingredient.count({ where: { restaurantId } })).toBe(2);
    expect(await db.auditEvent.count({ where: { restaurantId } })).toBe(0);
  });

  it("rejects unauthorized actors, missing acknowledgment, stale previews and foreign sources", async () => {
    const token = await review();
    scope.role = "waiter";
    expect((await execute(token)).status).toBe(401);
    scope.role = "operator";
    expect((await POST(request({ action: "confirm", token, targetId: b.id }), { params: Promise.resolve({ id: a.id }) })).status).toBe(400);
    expect((await post((await ingredient("Ajeno", { restaurantId: await tenant() })).id, b.id)).status).toBe(404);
    await stock(a.id, 1500, 4400000);
    expect(await execute(token)).toMatchObject({ status: 409, error: "stale" });
  });

  it("rolls everything back if the audit summary fails after reassignment", async () => {
    await stock(a.id, 10, 200);
    const token = await review();
    await expect(mergeIngredient({ restaurantId: scope.id, sourceId: a.id, targetId: b.id,
      confirm: { userId: scope.userId, token, summary() { throw new Error("audit-offline"); } } })).rejects.toThrow("audit-offline");
    expect(await db.stockLevel.findUnique({ where: { ingredientId: a.id } })).toMatchObject({ qtyBase: 10 });
    expect(await db.ingredientBarcode.count({ where: { ingredientId: a.id } })).toBe(1);
    expect(await db.stockMovement.count({ where: { ingredientId: a.id } })).toBe(1);
  });

  it("retains only one preferred supplier, even when the moved listing is edited", async () => {
    const left = await listing(a.id);
    supplierId = (await db.supplier.create({ data: { restaurantId: scope.id, name: "Dulces del Norte" } })).id;
    const right = await listing(b.id);
    const token = await review();
    const [result, response] = await Promise.all([execute(token),
      editPrice(request({ preferred: true, lastPriceCents: 4500000 }), { params: Promise.resolve({ id: left.id }) })]);
    expect(response.status).toBe(200);
    if (!result.ok) {
      expect(result.error).toBe("stale");
      expect((await execute(await review())).ok).toBe(true);
    }
    const listings = await db.supplierIngredient.findMany({ where: { ingredientId: b.id } });
    expect(listings).toHaveLength(2);
    expect(listings.find((l) => l.id === left.id)?.lastPriceCents).toBe(4500000);
    expect(listings.filter((l) => l.preferred)).toHaveLength(1);
    expect(listings.find((l) => l.preferred)?.id).toBe(result.ok ? left.id : right.id);
  });

  it("preserves the consumption of matching modifiers and removes a zero delta", async () => {
    const recipeId = (await dish()).id;
    await db.modifierRecipeItem.createMany({ data: [a, b].map((r, i) => ({
      recipeId, ingredientId: r.id, qtyBase: i ? 25 : -25, modifierId: "dulzor", optLabel: "Menos dulce",
    })) });
    expect((await post(a.id, b.id)).error).toBe("recipe");
    await db.recipeItem.create({ data: { recipeId, ingredientId: a.id, qtyBase: 30 } });
    expect((await execute(await review())).ok).toBe(true);
    expect(await db.modifierRecipeItem.count({ where: { recipeId } })).toBe(0);
  });

  it.each(["reverse", "fork", "repeat"])("serializes competing confirms: %s", async (mode) => {
    await stock(a.id, 750, 3500000);
    await stock(b.id, 1500, 7600000);
    const [from, to] = mode === "reverse" ? [b.id, a.id] : [a.id, mode === "fork" ? (await ingredient("Jarabe")).id : b.id];
    const token = await review();
    const other = await review(from, to);
    const results = await Promise.all([execute(token), post(from, to, other)]);
    expect(results.filter((r) => r.ok && !r.replay)).toHaveLength(1);
    expect(results.map((r) => r.status).sort()).toEqual([200, mode === "repeat" ? 200 : 404]);
    const where = { restaurantId: scope.id };
    expect(await db.auditEvent.count({ where })).toBe(1);
    expect((await db.stockLevel.aggregate({ where, _sum: { qtyBase: true, totalValueCents: true } }))._sum).toEqual({ qtyBase: 2250, totalValueCents: 11100000 });
  });

  it("serializes a supplier return behind a merge and accepts a retry on the surviving line", async () => {
    const restaurantId = scope.id;
    const po = await db.purchaseOrder.create({ data: { restaurantId, supplierId, number: 9, status: "received",
      receivedAt: new Date(), supplierInvoiceNumber: "FV-1", items: { create: { ingredientId: a.id,
        qtyOrderedBase: 1000, receivedQtyBase: 1000, expectedCostCents: 400000, receivedCostCents: 400000 } } },
      include: { items: true } });
    await stock(a.id, 1000, 400000);
    await stock(b.id, 500, 200000);
    const credit = (ingredientId: string) => returnCredit(request({
      supplierId, number: "NC-7", date: new Date().toISOString().slice(0, 10), kind: "return",
      totalCents: 40000, relatedPurchaseIds: [po.id],
      lines: [{ ingredientId, purchaseOrderItemId: po.items[0].id, qtyBase: 100, valueCents: 40000 }],
    }));
    const token = await review();
    let merge!: ReturnType<typeof execute>, note!: ReturnType<typeof credit>;
    // Hold the destination until the merge has the stock lock and the
    // return is waiting behind it. No timing assumptions or mocked locks.
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Ingredient" WHERE id = ${b.id} FOR UPDATE`;
      merge = execute(token);
      const waitFor = async (blocked: number) => {
        await vi.waitFor(async () => {
          const [row] = await tx.$queryRaw<{ n: number }[]>`
            WITH owner AS (
              SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted
                AND classid::bigint = (hashtext(${restaurantId})::bigint & 4294967295) AND objid = 731
            )
            SELECT count(DISTINCT l.pid)::int AS n FROM pg_locks l, owner
            WHERE NOT l.granted AND (l.pid = owner.pid OR owner.pid = ANY(pg_blocking_pids(l.pid)))`;
          expect(row.n).toBe(blocked);
        }, { interval: 10, timeout: 2000 });
      };
      await waitFor(1);
      note = credit(a.id);
      await waitFor(2);
    });
    const [result, response] = await Promise.all([merge, note]);
    expect(result.ok).toBe(true);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "ingredient_merged" });
    expect(await db.supplierCreditNote.count({ where: { restaurantId } })).toBe(0);
    expect((await credit(b.id)).status).toBe(201);
    expect(await db.stockLevel.findMany({ where: { restaurantId } })).toMatchObject([{ ingredientId: b.id, qtyBase: 1400, totalValueCents: 560000 }]);
    expect(await db.supplierCreditNoteLine.count({ where: { ingredientId: b.id } })).toBe(1);
  });

  it.each(["sale", "receipt", "count"])("serializes a merge with a real %s", async (mode) => {
    const restaurantId = scope.id;
    await stock(a.id, 1000, 5000000);
    await stock(b.id, 500, 2000000);
    const recipe = await dish();
    await db.recipeItem.create({ data: { recipeId: recipe.id, ingredientId: a.id, qtyBase: 25 } });
    const table = await db.table.create({ data: { restaurantId, number: 1, qrToken: randomUUID() } });
    const order = await db.order.create({ data: { restaurantId, status: "paid", tableId: table.id, shortCode: randomUUID().slice(0, 8),
      items: { create: { menuItemId: recipe.menuItemId, nameSnapshot: "Latte", priceCentsSnapshot: 1200000, qty: 2 } } } });
    const po = await db.purchaseOrder.create({ data: { restaurantId, supplierId, number: 1, status: "sent",
      items: { create: { ingredientId: a.id, qtyOrderedBase: 100, expectedCostCents: 500000 } } }, include: { items: true } });
    const token = await review();
    const other = async () => {
      if (mode === "sale") await consumeOrderStock(order.id);
      if (mode === "receipt") await db.$transaction((tx) => receivePurchaseOrder(tx, { restaurantId, purchaseOrderId: po.id,
        lines: [{ itemId: po.items[0].id, qtyBase: 100, costCents: 500000 }] }));
      if (mode === "count") expect((await openCount(request({}))).status).toBe(201);
    };
    const [result] = await Promise.all([execute(token), other()]);
    if (!result.ok) expect(result.error).toBe(mode === "count" ? "count" : "stale");
    const levels = await db.stockLevel.findMany({ where: { restaurantId } });
    const sum = levels.reduce((n, l) => n + l.qtyBase, 0);
    expect(sum).toBe(mode === "sale" ? 1450 : mode === "receipt" ? 1600 : 1500);
    if (mode === "count") expect((await db.stockCountItem.aggregate({ where: { count: { restaurantId } }, _sum: { expectedQty: true } }))._sum.expectedQty).toBe(sum);
    for (const l of levels) {
      const totals = await db.stockMovement.aggregate({ where: { ingredientId: l.ingredientId }, _sum: { qtyBase: true, valueCents: true } });
      expect(totals._sum).toEqual({ qtyBase: l.qtyBase, valueCents: l.totalValueCents });
    }
  });
});
