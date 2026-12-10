// Lo que PERSISTE una orden cuyas líneas van «sugeridas»: el formulario las
// manda sin valores fiscales y con el opt-in, y el servidor las resuelve con
// la misma regla que alimenta el mapa de la pantalla.
//
// Es la garantía que sostiene el rediseño: aunque la pantalla mostrara algo
// viejo, lo que se guarda lo decide el servidor.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { createPurchaseOrder } from "../src/lib/erp/purchasing";
import { GET as lineTaxDefaults } from "../src/app/api/operator/suppliers/[id]/line-tax-defaults/route";
import { parseLineTax } from "../src/lib/erp/purchaseLineTax";

const scope = vi.hoisted(() => ({ restaurantId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: null }),
  isDenied: () => false,
}));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { id: "sug-actor", email: "sug@example.invalid", role: "operator" } }) }));

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/[a-z_]*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];
let restaurantId = "";
let supplierId = "";
let orderNumber = 0;

const makeIngredient = (data: Record<string, unknown> = {}) =>
  db.ingredient.create({ data: { restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "count", ...data } });

const received = (ingredientId: string, taxPct: number, supplier = supplierId) =>
  db.purchaseOrder.create({ data: {
    restaurantId, supplierId: supplier, number: ++orderNumber, status: "received",
    createdAt: new Date("2026-05-01"), receivedAt: new Date("2026-05-01"),
    items: { create: [{
      ingredientId, qtyOrderedBase: 1000, expectedCostCents: 100_000, taxPct,
      receivedQtyBase: 1000, lastReceivedAt: new Date("2026-05-01"),
    }] },
  } });

/** El mapa tal como lo recibe la pantalla. */
async function mapOf(supplier = supplierId): Promise<Record<string, string>> {
  const res = await lineTaxDefaults(
    new Request(`http://localhost/api/operator/suppliers/${supplier}/line-tax-defaults`),
    { params: Promise.resolve({ id: supplier }) },
  );
  return (await res.json()).defaults ?? {};
}

beforeEach(async () => {
  const restaurant = await db.restaurant.create({ data: {
    name: "Sugeridas", slug: `sug-${randomUUID()}`, country: "CO", enabledModules: ["inventory", "purchasing"],
  } });
  restaurantId = restaurant.id;
  scope.restaurantId = restaurant.id;
  tenants.push(restaurant.id);
  supplierId = (await db.supplier.create({ data: { restaurantId, name: "Proveedor" } })).id;
  orderNumber = 0;
});

afterAll(async () => {
  await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("lo que muestra el mapa es lo que guarda el servidor", () => {
  it("cada insumo del mapa se guarda con el impuesto que el mapa anuncia", async () => {
    const propio = await makeIngredient({ purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    const porHistorial = await makeIngredient();
    await received(porHistorial.id, 5);
    const sinNada = await makeIngredient();

    const mapa = await mapOf();
    // El mapa solo trae los que tienen impuesto por defecto.
    expect(mapa[propio.id]).toBe("iva:19+inc");
    expect(mapa[porHistorial.id]).toBe("iva:5");
    expect(mapa[sinNada.id]).toBeUndefined();

    // La pantalla manda las tres SIN valores fiscales y con el opt-in.
    const order = await db.$transaction((tx) => createPurchaseOrder(tx, {
      restaurantId, supplierId,
      lines: [propio, porHistorial, sinNada].map((i) => ({
        ingredientId: i.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true,
      })) as never,
    }));

    const items = await db.purchaseOrderItem.findMany({ where: { purchaseOrderId: order.id } });
    for (const item of items) {
      const anunciado = mapa[item.ingredientId];
      const esperado = anunciado ? parseLineTax(anunciado)!.ivaPct : 0;
      expect(item.taxPct, `el insumo ${item.ingredientId} no coincide con el mapa`).toBe(esperado);
    }
  });

  it("el mapa y lo guardado coinciden también al cambiar de proveedor", async () => {
    const ing = await makeIngredient();
    const otro = await db.supplier.create({ data: { restaurantId, name: "Otro" } });
    await received(ing.id, 5, supplierId);
    await received(ing.id, 19, otro.id);

    for (const supplier of [supplierId, otro.id]) {
      const mapa = await mapOf(supplier);
      const order = await db.$transaction((tx) => createPurchaseOrder(tx, {
        restaurantId, supplierId: supplier,
        lines: [{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true }] as never,
      }));
      const item = await db.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: order.id } });
      expect(item.taxPct).toBe(parseLineTax(mapa[ing.id]!)!.ivaPct);
    }
  });

  it("todos los códigos que emite el mapa son legibles por el lector estricto", async () => {
    // Si el servidor emitiera un código que el cliente rechaza, la pantalla
    // se quedaría bloqueada para siempre.
    for (const pct of [0, 5, 19]) {
      for (const inc of [false, true]) {
        await makeIngredient({ purchaseTaxIvaPct: pct, purchaseTaxInc: inc });
      }
    }
    const mapa = await mapOf();
    expect(Object.keys(mapa).length).toBeGreaterThan(0);
    for (const code of Object.values(mapa)) {
      expect(parseLineTax(code), `código no legible: ${code}`).not.toBeNull();
    }
  });
});
