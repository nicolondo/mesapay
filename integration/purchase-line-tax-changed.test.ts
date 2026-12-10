// El impuesto sugerido puede cambiar entre que el operador lo VE y pulsa
// guardar: basta que alguien edite la ficha del insumo o entre otra compra
// recibida. Antes se guardaba lo nuevo en silencio y una recepción que
// mostraba 1.050 quedaba en 1.190.
//
// Control optimista: cada línea sugerida viaja con lo que se mostró
// (`taxExpected`). El servidor resuelve DENTRO de la transacción y, si no
// coincide, no crea ni recibe nada y responde 409 con los valores vigentes.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { POST as createOrder } from "../src/app/api/operator/purchase-orders/route";

const scope = vi.hoisted(() => ({ restaurantId: "", userId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: "CO", userId: scope.userId }),
  isDenied: () => false,
}));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { id: scope.userId, email: "tc@example.invalid", role: "operator" } }) }));

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/[a-z_]*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];
let supplierId = "";
let orderNumber = 0;

const post = (body: unknown) => createOrder(new Request("http://localhost/api/operator/purchase-orders", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}));

const makeIngredient = (data: Record<string, unknown> = {}) =>
  db.ingredient.create({ data: { restaurantId: scope.restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "count", ...data } });

const received = (ingredientId: string, taxPct: number, at: Date) =>
  db.purchaseOrder.create({ data: {
    restaurantId: scope.restaurantId, supplierId, number: ++orderNumber, status: "received",
    createdAt: at, receivedAt: at,
    items: { create: [{
      ingredientId, qtyOrderedBase: 1000, expectedCostCents: 100_000, taxPct,
      receivedQtyBase: 1000, lastReceivedAt: at,
    }] },
  } });

/** Lo que manda el formulario para una línea sugerida: opt-in + lo mostrado. */
const suggested = (ingredientId: string, taxExpected: string) =>
  ({ ingredientId, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true, taxExpected });

const countOrders = () => db.purchaseOrder.count({ where: { restaurantId: scope.restaurantId } });

beforeEach(async () => {
  const restaurant = await db.restaurant.create({ data: {
    name: "Impuesto cambiado", slug: `tc-${randomUUID()}`, country: "CO",
    enabledModules: ["inventory", "purchasing"],
  } });
  scope.restaurantId = restaurant.id;
  tenants.push(restaurant.id);
  supplierId = (await db.supplier.create({ data: { restaurantId: restaurant.id, name: "Proveedor" } })).id;
  scope.userId = (await db.user.create({ data: {
    email: `tc-${randomUUID()}@example.test`, passwordHash: "!pending-test", role: "operator", restaurantId: restaurant.id,
  } })).id;
  orderNumber = 0;
});

afterAll(async () => {
  await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.user.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("409 cuando lo mostrado ya no es lo que se guardaría", () => {
  it("la ficha del insumo bajó del 19 % al 5 %", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    // El operador vio 19 %; entretanto alguien lo cambió a 5 %.
    await db.ingredient.update({ where: { id: ing.id }, data: { purchaseTaxIvaPct: 5 } });
    const antes = await countOrders();

    const res = await post({ supplierId, lines: [suggested(ing.id, "iva:19")] });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe("tax_changed");
    expect(body.lines).toEqual([{ ingredientId: ing.id, taxExpected: "iva:19", taxActual: "iva:5" }]);
    // No se creó NADA.
    expect(await countOrders()).toBe(antes);

    // Al confirmar lo que ahora se muestra, se guarda eso mismo.
    const ok = await post({ supplierId, lines: [suggested(ing.id, "iva:5")] });
    expect(ok.status).toBe(201);
    const item = await db.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrder: { restaurantId: scope.restaurantId } } });
    expect(item.taxPct).toBe(5);
  });

  it("entró otra recepción más reciente al 19 %", async () => {
    const ing = await makeIngredient();
    await received(ing.id, 5, new Date("2026-01-01"));
    // El operador vio el 5 %; llega una recepción posterior al 19 %.
    await received(ing.id, 19, new Date("2026-09-01"));
    const antes = await countOrders();

    const res = await post({ supplierId, lines: [suggested(ing.id, "iva:5")] });
    expect(res.status).toBe(409);
    expect((await res.json()).lines).toEqual([{ ingredientId: ing.id, taxExpected: "iva:5", taxActual: "iva:19" }]);
    expect(await countOrders()).toBe(antes);
  });

  it("un insumo SIN impuesto adquirió uno después de la lectura", async () => {
    const ing = await makeIngredient();
    const antes = await countOrders();
    await db.ingredient.update({ where: { id: ing.id }, data: { purchaseTaxIvaPct: 19 } });

    const res = await post({ supplierId, lines: [suggested(ing.id, "none")] });
    expect(res.status).toBe(409);
    expect((await res.json()).lines).toEqual([{ ingredientId: ing.id, taxExpected: "none", taxActual: "iva:19" }]);
    expect(await countOrders()).toBe(antes);
  });

  it("con «Ya recibí»: ni orden, ni recepción, ni movimiento de inventario", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19, trackInventory: true });
    await db.ingredient.update({ where: { id: ing.id }, data: { purchaseTaxIvaPct: 5 } });
    const antes = await countOrders();

    const res = await post({
      supplierId,
      // «Ya recibí esta mercancía»: la misma petición, con la factura.
      receive: { supplierInvoiceNumber: `FE-${randomUUID().slice(0, 8)}`, retefuenteCents: 0, reteIvaCents: 0, reteIcaCents: 0 },
      lines: [suggested(ing.id, "iva:19")],
    });
    expect(res.status).toBe(409);
    expect(await countOrders()).toBe(antes);
    expect(await db.purchaseOrder.count({ where: { restaurantId: scope.restaurantId, status: "received" } })).toBe(0);
    expect(await db.stockMovement.count({ where: { restaurantId: scope.restaurantId } })).toBe(0);
  });

  it("una sola línea discrepante impide guardar TODA la orden", async () => {
    const estable = await makeIngredient({ purchaseTaxIvaPct: 5 });
    const cambiado = await makeIngredient({ purchaseTaxIvaPct: 19 });
    await db.ingredient.update({ where: { id: cambiado.id }, data: { purchaseTaxIvaPct: 5 } });
    const antes = await countOrders();

    const res = await post({ supplierId, lines: [suggested(estable.id, "iva:5"), suggested(cambiado.id, "iva:19")] });
    expect(res.status).toBe(409);
    expect((await res.json()).lines).toEqual([{ ingredientId: cambiado.id, taxExpected: "iva:19", taxActual: "iva:5" }]);
    expect(await countOrders()).toBe(antes);
  });
});

describe("lo que SÍ se guarda sin preguntar", () => {
  it("control: un 0 explícito no depende del mapa y se guarda aunque cambie el catálogo", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 0 });
    await db.ingredient.update({ where: { id: ing.id }, data: { purchaseTaxIvaPct: 19 } });
    const res = await post({ supplierId, lines: [{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxPct: 0 }] });
    expect(res.status).toBe(201);
    const item = await db.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrder: { restaurantId: scope.restaurantId } } });
    expect(item.taxPct).toBe(0);
  });

  it("control: si nada cambió, coincide y se guarda", async () => {
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const res = await post({ supplierId, lines: [suggested(ing.id, "iva:19")] });
    expect(res.status).toBe(201);
    const item = await db.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrder: { restaurantId: scope.restaurantId } } });
    expect(item.taxPct).toBe(19);
  });

  it("la orden SUGERIDA por proveedor conserva su contrato: opt-in sin `taxExpected`", async () => {
    // Esa pantalla no muestra IVA, así que no hay nada que contrastar.
    const ing = await makeIngredient({ purchaseTaxIvaPct: 19 });
    const res = await post({ supplierId, lines: [{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, taxDefault: true }] });
    expect(res.status).toBe(201);
    const item = await db.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrder: { restaurantId: scope.restaurantId } } });
    expect(item.taxPct).toBe(19);
  });
});
