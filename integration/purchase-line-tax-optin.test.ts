// Hallazgo 1 — El servidor solo resuelve el impuesto por defecto cuando la
// petición LO PIDE (`taxDefault: true`).
//
// Resolverlo para todo `taxPct` ausente cambió el contrato: la confirmación
// de una factura valida el Total impreso contando la omisión como 0 % y
// después guardaba el 19 % del insumo. Una factura de 100.000 quedaba
// recibida por 119.000 sin avisar.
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

const makeIngredient = (data: Record<string, unknown> = {}) =>
  db.ingredient.create({ data: { restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "count", ...data } });

const createOrder = (lines: Record<string, unknown>[]) =>
  db.$transaction((tx) => createPurchaseOrder(tx, { restaurantId, supplierId, lines: lines as never }));

const taxOf = async (orderId: string) =>
  (await db.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: orderId } })).taxPct;

beforeEach(async () => {
  const restaurant = await db.restaurant.create({ data: {
    name: "Opt-in", slug: `optin-${randomUUID()}`, country: "CO", enabledModules: ["inventory", "purchasing"],
  } });
  restaurantId = restaurant.id;
  tenants.push(restaurant.id);
  supplierId = (await db.supplier.create({ data: { restaurantId, name: "Proveedor" } })).id;
});

afterAll(async () => {
  await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("sin pedirlo, «ausente» vuelve a significar CERO (como en main)", () => {
  it("una línea que omite la tarifa se guarda al 0 %, aunque el insumo tenga 19 %", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000 }]);
    expect(await taxOf(order.id)).toBe(0);
  });

  it("quien ya validó su total con «ausente = 0» sigue cuadrando", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000 }]);
    const saved = await db.purchaseOrder.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
    // Bruto = neto, porque no hay IVA: es lo que el llamador contó.
    expect(saved.items[0]).toMatchObject({ expectedCostCents: 100_000, taxPct: 0 });
  });
});

describe("pidiéndolo expresamente, se resuelve con la regla", () => {
  it("`taxDefault: true` toma el impuesto del insumo", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true }]);
    expect(await taxOf(order.id)).toBe(19);
  });

  it("una tarifa explícita manda aunque se pida el valor por defecto", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxPct: 5, taxDefault: true }]);
    expect(await taxOf(order.id)).toBe(5);
  });

  it("un 0 explícito también manda sobre el valor por defecto", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const order = await createOrder([{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxPct: 0, taxDefault: true }]);
    expect(await taxOf(order.id)).toBe(0);
  });

  it("se decide línea por línea dentro de la misma orden", async () => {
    const conDefecto = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const sinPedirlo = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const order = await createOrder([
      { ingredientId: conDefecto.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true },
      { ingredientId: sinPedirlo.id, qtyBase: 1000, expectedCostCents: 100_000 },
    ]);
    const items = await db.purchaseOrderItem.findMany({ where: { purchaseOrderId: order.id } });
    const byIngredient = new Map(items.map((i) => [i.ingredientId, i.taxPct]));
    expect(byIngredient.get(conDefecto.id)).toBe(19);
    expect(byIngredient.get(sinPedirlo.id)).toBe(0);
  });
});
