// H1 — La PRECEDENCIA con la que el servidor resuelve el impuesto de una
// línea nueva, cuando la petición lo pide (`taxDefault: true`).
//
// El disparador —opt-in, nunca global— se prueba en
// `purchase-line-tax-optin.test.ts`. Acá se comprueban los cuatro niveles:
// ficha del insumo > última compra recibida a ESE proveedor > última
// recibida con cualquiera > sin impuesto.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { createPurchaseOrder } from "../src/lib/erp/purchasing";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/[a-z_]*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];
let restaurantId = "";
let supplierId = "";
let otherSupplierId = "";
let orderNumber = 0;

const makeIngredient = (data: Record<string, unknown> = {}) =>
  db.ingredient.create({ data: { restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "count", ...data } });

/** Una compra anterior de ese insumo. Por defecto RECIBIDA. */
const pastPurchase = (ingredientId: string, taxPct: number, opts: { supplier?: string; received?: boolean; at?: Date } = {}) =>
  db.purchaseOrder.create({ data: {
    restaurantId, supplierId: opts.supplier ?? supplierId, number: ++orderNumber,
    status: opts.received === false ? "draft" : "received",
    createdAt: opts.at ?? new Date("2026-05-01"),
    receivedAt: opts.received === false ? null : (opts.at ?? new Date("2026-05-01")),
    items: { create: [{
      ingredientId, qtyOrderedBase: 1000, expectedCostCents: 100_000, taxPct,
      receivedQtyBase: opts.received === false ? 0 : 1000,
      lastReceivedAt: opts.received === false ? null : (opts.at ?? new Date("2026-05-01")),
    }] },
  } });

/** Crea una orden como lo hace la acción sugerida: SIN impuesto en la línea. */
const createOrder = (lines: Record<string, unknown>[], supplier = supplierId) =>
  db.$transaction((tx) => createPurchaseOrder(tx, {
    restaurantId, supplierId: supplier,
    lines: lines as never,
  }));

const lineOf = async (orderId: string) =>
  db.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: orderId }, select: { taxPct: true, expectedIncCents: true } });

beforeEach(async () => {
  const restaurant = await db.restaurant.create({ data: {
    name: "Impuesto por defecto", slug: `line-tax-${randomUUID()}`, country: "CO",
    enabledModules: ["inventory", "purchasing"],
  } });
  restaurantId = restaurant.id;
  tenants.push(restaurant.id);
  supplierId = (await db.supplier.create({ data: { restaurantId, name: "Proveedor" } })).id;
  otherSupplierId = (await db.supplier.create({ data: { restaurantId, name: "Otro proveedor" } })).id;
  orderNumber = 0;
});

afterAll(async () => {
  await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("una línea nueva sin impuesto explícito", () => {
  it("toma el impuesto DEFINIDO en el insumo (H1: la orden sugerida ya no guarda IVA 0)", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true }]);
    expect(await lineOf(order.id)).toMatchObject({ taxPct: 19 });
  });

  it("si el insumo no dice nada, la última compra RECIBIDA a ESE proveedor", async () => {
    const ing = await makeIngredient();
    await pastPurchase(ing.id, 5);
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true }]);
    expect((await lineOf(order.id)).taxPct).toBe(5);
  });

  it("el proveedor de la orden manda sobre lo comprado a otro", async () => {
    const ing = await makeIngredient();
    await pastPurchase(ing.id, 5, { supplier: supplierId, at: new Date("2026-01-01") });
    await pastPurchase(ing.id, 19, { supplier: otherSupplierId, at: new Date("2026-09-01") });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true }]);
    expect((await lineOf(order.id)).taxPct).toBe(5);
  });

  it("sin compras a ese proveedor, vale la de cualquier otro", async () => {
    const ing = await makeIngredient();
    await pastPurchase(ing.id, 19, { supplier: otherSupplierId });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true }]);
    expect((await lineOf(order.id)).taxPct).toBe(19);
  });

  it("sin ficha ni historial recibido, nace SIN impuesto", async () => {
    const ing = await makeIngredient();
    await pastPurchase(ing.id, 19, { received: false });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true }]);
    expect((await lineOf(order.id)).taxPct).toBe(0);
  });

  it("no inventa el importe del consumo: la marca no crea un valor", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 0, purchaseTaxInc: true });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true }]);
    expect(await lineOf(order.id)).toMatchObject({ taxPct: 0, expectedIncCents: 0 });
  });
});

describe("lo explícito se respeta siempre", () => {
  it("un 0 EXPLÍCITO no se reemplaza por el impuesto del insumo", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxPct: 0, taxDefault: true }]);
    expect((await lineOf(order.id)).taxPct).toBe(0);
  });

  it("una tarifa explícita manda sobre la ficha y el historial", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    await pastPurchase(ing.id, 5);
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxPct: 8, taxDefault: true }]);
    expect((await lineOf(order.id)).taxPct).toBe(8);
  });

  it("los importes documentales de una factura se conservan", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const order = await createOrder([{
      ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000,
      taxPct: 5, expectedTaxCents: 5_000, expectedIncCents: 7_500, taxDefault: true,
    }]);
    const line = await db.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: order.id } });
    expect(line).toMatchObject({ taxPct: 5, expectedTaxCents: 5_000, expectedIncCents: 7_500 });
  });

  it("resuelve cada línea por su cuenta, sin contagiarse entre ellas", async () => {
    const conIva = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const sinNada = await makeIngredient();
    const order = await createOrder([
      { ingredientId: conIva.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true },
      { ingredientId: sinNada.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true },
    ]);
    const items = await db.purchaseOrderItem.findMany({ where: { purchaseOrderId: order.id }, orderBy: { id: "asc" } });
    const byIngredient = new Map(items.map((i) => [i.ingredientId, i.taxPct]));
    expect(byIngredient.get(conIva.id)).toBe(19);
    expect(byIngredient.get(sinNada.id)).toBe(0);
  });
});
