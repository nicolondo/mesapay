// Hallazgo 1 — El Total impreso que se valida y lo que se guarda tienen que
// ser el MISMO número.
//
// Una línea de factura que omite los campos fiscales cuenta como IVA 0 en el
// control del total; si al guardar se le aplicara el impuesto del insumo, la
// factura de 100.000 quedaría recibida por 119.000 sin avisar a nadie.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { purchaseOrderTotals } from "../src/lib/erp/purchaseTax";
import { POST as confirmInvoice } from "../src/app/api/operator/purchase-invoices/[id]/confirm/route";

const scope = vi.hoisted(() => ({ restaurantId: "", country: "CO", userId: "" }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => ({ restaurantId: scope.restaurantId, country: scope.country, userId: null }),
  isDenied: () => false,
}));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { id: scope.userId, email: "pt@example.invalid", role: "operator" } }) }));

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/[a-z_]*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];
let supplierId = "";

/** Confirma una factura de total impreso 100.000 con UNA línea. */
async function confirmOneLine(line: Record<string, unknown>) {
  const upload = await db.purchaseInvoiceUpload.create({ data: {
    restaurantId: scope.restaurantId, fileUrl: "/uploads/v.pdf", status: "pending",
    extraction: { invoiceTotalCents: 100_000 },
  } });
  const response = await confirmInvoice(
    new Request("http://localhost/api/operator/purchase-invoices/x/confirm", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        supplierId, mode: "receive", supplierInvoiceNumber: randomUUID(),
        lines: [{ qtyBase: 1000, expectedCostCents: 100_000, sourceLineIndex: 0, ...line }],
      }),
    }),
    { params: Promise.resolve({ id: upload.id }) },
  );
  return response;
}

const savedTotals = async (response: Response) => {
  const order = await db.purchaseOrder.findUniqueOrThrow({
    where: { id: (await response.json()).order.id }, include: { items: true },
  });
  return { status: order.status, taxPct: order.items[0].taxPct, gross: purchaseOrderTotals(order, "received").totalCents };
};

beforeEach(async () => {
  const restaurant = await db.restaurant.create({ data: {
    name: "Total impreso", slug: `printed-${randomUUID()}`, country: "CO",
    enabledModules: ["inventory", "purchasing"],
  } });
  scope.restaurantId = restaurant.id;
  tenants.push(restaurant.id);
  supplierId = (await db.supplier.create({ data: { restaurantId: restaurant.id, name: "Proveedor" } })).id;
  scope.userId = (await db.user.create({ data: {
    email: `printed-${randomUUID()}@example.test`, passwordHash: "!pending-test",
    role: "operator", restaurantId: restaurant.id,
  } })).id;
});

afterAll(async () => {
  await db.purchaseInvoiceUpload.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.user.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("confirmar una factura", () => {
  it("una línea SIN campos fiscales se recibe por el total impreso, no por el del insumo", async () => {
    const ing = await db.ingredient.create({ data: {
      restaurantId: scope.restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "count",
      purchaseTaxIvaPct: 19, purchaseTaxInc: true,
    } });
    const response = await confirmOneLine({ ingredientId: ing.id });
    expect(response.status).toBe(201);
    expect(await savedTotals(response)).toEqual({ status: "received", taxPct: 0, gross: 100_000 });
  });

  it("un IVA explícito del documento se respeta tal cual", async () => {
    const ing = await db.ingredient.create({ data: {
      restaurantId: scope.restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "count", purchaseTaxIvaPct: 19,
    } });
    const response = await confirmOneLine({ ingredientId: ing.id, taxPct: 0 });
    expect(response.status).toBe(201);
    expect(await savedTotals(response)).toMatchObject({ taxPct: 0, gross: 100_000 });
  });

  it("el impuesto del insumo NO se cuela tampoco en borrador", async () => {
    const ing = await db.ingredient.create({ data: {
      restaurantId: scope.restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "count", purchaseTaxIvaPct: 19,
    } });
    const upload = await db.purchaseInvoiceUpload.create({ data: {
      restaurantId: scope.restaurantId, fileUrl: "/uploads/v.pdf", status: "pending",
      extraction: { invoiceTotalCents: 100_000 },
    } });
    const response = await confirmInvoice(
      new Request("http://localhost/api/operator/purchase-invoices/x/confirm", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          supplierId, mode: "draft", supplierInvoiceNumber: randomUUID(),
          lines: [{ ingredientId: ing.id, qtyBase: 1000, expectedCostCents: 100_000, sourceLineIndex: 0 }],
        }),
      }),
      { params: Promise.resolve({ id: upload.id }) },
    );
    expect(response.status).toBe(201);
    const order = await db.purchaseOrder.findUniqueOrThrow({
      where: { id: (await response.json()).order.id }, include: { items: true },
    });
    expect(order.items[0].taxPct).toBe(0);
  });
});
