// El impuesto «de la última compra» que la lista de Insumos muestra atenuado
// cuando el insumo todavía no tiene el suyo.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { lastPurchaseTaxByIngredient, lineTaxSourcesFor } from "../src/lib/erp/ingredientPurchaseTaxHistory";

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];
let restaurantId = "";
let supplierId = "";
let orderNumber = 0;

const makeIngredient = (data: Record<string, unknown> = {}) => db.ingredient.create({
  data: { restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "mass", ...data },
});

/**
 * Una orden con una línea por insumo. Por defecto RECIBIDA: lo que cuenta
 * como historial es lo que llegó. `received: false` deja un borrador.
 */
const makeOrder = (
  lines: { ingredientId: string; taxPct: number; incCents?: number }[],
  opts: { createdAt: Date; status?: "sent" | "canceled" | "received"; received?: boolean; supplier?: string },
) => db.purchaseOrder.create({
  data: {
    restaurantId, supplierId: opts.supplier ?? supplierId, number: ++orderNumber,
    status: opts.status ?? (opts.received === false ? "draft" : "received"),
    createdAt: opts.createdAt,
    receivedAt: opts.received === false ? null : opts.createdAt,
    items: { create: lines.map((l) => ({
      ingredientId: l.ingredientId, qtyOrderedBase: 1000, expectedCostCents: 100_000,
      taxPct: l.taxPct, expectedIncCents: l.incCents ?? 0,
      receivedQtyBase: opts.received === false ? 0 : 1000,
      lastReceivedAt: opts.received === false ? null : opts.createdAt,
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

  it("un BORRADOR no es evidencia: no tapa la compra recibida anterior", async () => {
    const rice = await makeIngredient();
    const onlyDraft = await makeIngredient();
    await makeOrder([{ ingredientId: rice.id, taxPct: 19 }], { createdAt: new Date("2026-01-01") });
    await makeOrder(
      [{ ingredientId: rice.id, taxPct: 5 }, { ingredientId: onlyDraft.id, taxPct: 5 }],
      { createdAt: new Date("2026-06-01"), received: false },
    );
    const map = await lastPurchaseTaxByIngredient(db, restaurantId);
    expect(map.get(rice.id)).toEqual({ ivaPct: 19, inc: false });
    expect(map.has(onlyDraft.id)).toBe(false);
  });

  it("con MUCHAS líneas, ningún insumo se queda sin su historial", async () => {
    // H5: con un tope global de líneas, un borrador grande desplazaba a los
    // insumos comprados de verdad. La elección es por insumo, en la base.
    const many = [];
    for (let n = 0; n < 60; n += 1) many.push(await makeIngredient());
    for (const [n, ing] of many.entries()) {
      await makeOrder([{ ingredientId: ing.id, taxPct: 19 }], { createdAt: new Date(2026, 0, 1 + (n % 27)) });
    }
    // Un borrador enorme que toca a casi todos, con otra tarifa.
    await makeOrder(many.slice(1).map((i) => ({ ingredientId: i.id, taxPct: 5 })), {
      createdAt: new Date("2026-12-01"), received: false,
    });
    const map = await lastPurchaseTaxByIngredient(db, restaurantId);
    expect(map.size).toBe(many.length);
    for (const ing of many) expect(map.get(ing.id)).toEqual({ ivaPct: 19, inc: false });
  });

  it("elige la más reciente por fecha de RECEPCIÓN, no por creación", async () => {
    const rice = await makeIngredient();
    // Creada antes pero recibida después: manda la recepción.
    const vieja = await makeOrder([{ ingredientId: rice.id, taxPct: 5 }], { createdAt: new Date("2026-01-01") });
    await makeOrder([{ ingredientId: rice.id, taxPct: 19 }], { createdAt: new Date("2026-02-01") });
    await db.purchaseOrderItem.updateMany({
      where: { purchaseOrderId: vieja.id },
      data: { lastReceivedAt: new Date("2026-09-01") },
    });
    expect((await lastPurchaseTaxByIngredient(db, restaurantId)).get(rice.id)).toEqual({ ivaPct: 5, inc: false });
  });

  it("acota a los insumos preguntados", async () => {
    const a = await makeIngredient();
    const b = await makeIngredient();
    await makeOrder([{ ingredientId: a.id, taxPct: 19 }, { ingredientId: b.id, taxPct: 5 }], { createdAt: new Date("2026-06-01") });
    const map = await lastPurchaseTaxByIngredient(db, restaurantId, [a.id]);
    expect([...map.keys()]).toEqual([a.id]);
    expect(await lastPurchaseTaxByIngredient(db, restaurantId, [])).toEqual(new Map());
  });

  it("el nivel 2 mira solo las compras a ESE proveedor", async () => {
    const rice = await makeIngredient();
    const otro = await db.supplier.create({ data: { restaurantId, name: "Otro proveedor" } });
    await makeOrder([{ ingredientId: rice.id, taxPct: 19 }], { createdAt: new Date("2026-01-01") });
    await makeOrder([{ ingredientId: rice.id, taxPct: 5 }], { createdAt: new Date("2026-06-01"), supplier: otro.id });
    // Con cualquier proveedor manda la más reciente (la del otro, al 5 %).
    expect((await lastPurchaseTaxByIngredient(db, restaurantId)).get(rice.id)).toEqual({ ivaPct: 5, inc: false });
    // Con ESTE proveedor, la suya, aunque sea más vieja. La instantánea
    // trae los tres niveles juntos, en una sola sentencia.
    expect((await lineTaxSourcesFor(db, restaurantId, supplierId, [rice.id])).get(rice.id)).toEqual({
      ingredient: null, supplier: { ivaPct: 19, inc: false }, any: { ivaPct: 5, inc: false },
    });
    expect((await lineTaxSourcesFor(db, restaurantId, otro.id, [rice.id])).get(rice.id)).toEqual({
      ingredient: null, supplier: { ivaPct: 5, inc: false }, any: { ivaPct: 5, inc: false },
    });
  });

  it("la instantánea trae la ficha del insumo, y sin compras deja los dos niveles vacíos", async () => {
    const fijo = await makeIngredient({ purchaseTaxIvaPct: 8, purchaseTaxInc: true });
    expect((await lineTaxSourcesFor(db, restaurantId, supplierId, [fijo.id])).get(fijo.id)).toEqual({
      ingredient: { ivaPct: 8, inc: true }, supplier: null, any: null,
    });
    // Un insumo de otro comercio no entra en la instantánea.
    const other = await db.restaurant.create({ data: { name: "Ajeno", slug: `ajeno-${randomUUID()}` } });
    tenants.push(other.id);
    expect((await lineTaxSourcesFor(db, other.id, supplierId, [fijo.id])).size).toBe(0);
    expect((await lineTaxSourcesFor(db, restaurantId, supplierId, [])).size).toBe(0);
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
