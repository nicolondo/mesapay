// El impuesto «de la última compra» que la lista de Insumos muestra atenuado
// cuando el insumo todavía no tiene el suyo.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { lastPurchaseTaxByIngredient } from "../src/lib/erp/ingredientPurchaseTaxHistory";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];
let restaurantId = "";
let supplierId = "";
let orderNumber = 0;

const makeIngredient = () => db.ingredient.create({
  data: { restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "mass" },
});

/** Una orden con una línea por insumo. `createdAt` ordena cuál es la última. */
const makeOrder = (
  lines: { ingredientId: string; taxPct: number; incCents?: number }[],
  opts: { createdAt: Date; status?: "sent" | "canceled" },
) => db.purchaseOrder.create({
  data: {
    restaurantId, supplierId, number: ++orderNumber,
    status: opts.status ?? "sent", createdAt: opts.createdAt,
    items: { create: lines.map((l) => ({
      ingredientId: l.ingredientId, qtyOrderedBase: 1000, expectedCostCents: 100_000,
      taxPct: l.taxPct, expectedIncCents: l.incCents ?? 0,
    })) },
  },
});

beforeEach(async () => {
  const restaurant = await db.restaurant.create({ data: {
    name: "Purchase tax history", slug: `tax-history-${randomUUID()}`,
    enabledModules: ["inventory", "purchasing", "recipes"],
  } });
  restaurantId = restaurant.id;
  tenants.push(restaurant.id);
  supplierId = (await db.supplier.create({ data: { restaurantId, name: "Proveedor" } })).id;
  orderNumber = 0;
});

afterAll(async () => {
  await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("lastPurchaseTaxByIngredient", () => {
  it("devuelve el impuesto de la compra MÁS RECIENTE de cada insumo", async () => {
    const rice = await makeIngredient();
    const oil = await makeIngredient();
    await makeOrder([{ ingredientId: rice.id, taxPct: 5 }, { ingredientId: oil.id, taxPct: 0 }], { createdAt: new Date("2026-01-01") });
    await makeOrder([{ ingredientId: rice.id, taxPct: 19 }], { createdAt: new Date("2026-06-01") });
    const map = await lastPurchaseTaxByIngredient(db, restaurantId);
    expect(map.get(rice.id)).toEqual({ ivaPct: 19, inc: false });
    expect(map.get(oil.id)).toEqual({ ivaPct: 0, inc: false });
  });

  it("detecta el impuesto al consumo de la línea", async () => {
    const beer = await makeIngredient();
    await makeOrder([{ ingredientId: beer.id, taxPct: 19, incCents: 8000 }], { createdAt: new Date("2026-06-01") });
    expect((await lastPurchaseTaxByIngredient(db, restaurantId)).get(beer.id)).toEqual({ ivaPct: 19, inc: true });
  });

  it("una orden ANULADA no es evidencia: no pisa la anterior ni aporta sola", async () => {
    const rice = await makeIngredient();
    const only = await makeIngredient();
    await makeOrder([{ ingredientId: rice.id, taxPct: 5 }], { createdAt: new Date("2026-01-01") });
    await makeOrder([{ ingredientId: rice.id, taxPct: 19 }, { ingredientId: only.id, taxPct: 19 }], { createdAt: new Date("2026-06-01"), status: "canceled" });
    const map = await lastPurchaseTaxByIngredient(db, restaurantId);
    expect(map.get(rice.id)).toEqual({ ivaPct: 5, inc: false });
    expect(map.has(only.id)).toBe(false);
  });

  it("un insumo que nunca se compró no aparece en el mapa", async () => {
    const fresh = await makeIngredient();
    expect((await lastPurchaseTaxByIngredient(db, restaurantId)).has(fresh.id)).toBe(false);
  });

  it("no mezcla comercios", async () => {
    const mine = await makeIngredient();
    await makeOrder([{ ingredientId: mine.id, taxPct: 19 }], { createdAt: new Date("2026-06-01") });
    const other = await db.restaurant.create({ data: { name: "Otro", slug: `otro-${randomUUID()}` } });
    tenants.push(other.id);
    expect((await lastPurchaseTaxByIngredient(db, other.id)).size).toBe(0);
  });
});
