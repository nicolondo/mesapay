import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { createBackup, restoreSnapshot } from "../src/lib/backups";
import { POST as reset } from "../src/app/api/admin/restaurants/[id]/reset-data/route";

vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { role: "platform_admin" } }) }));
vi.mock("../src/lib/auditLog", () => ({ recordAuditEvent: vi.fn() }));

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["localhost", "127.0.0.1"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}
const tenants: string[] = [];
let restaurantId: string;
let purchaseOrderId: string;
let conceptId: string;

async function fixture() {
  const { id: restaurantId } = await db.restaurant.create({ data: { name: "Casa del Trigo", slug: randomUUID() } });
  tenants.push(restaurantId);
  const { id: supplierId } = await db.supplier.create({ data: { restaurantId, name: "Molino Oriental" } });
  const { id: conceptId } = await db.retentionConcept.create({ data: {
    restaurantId, kind: "retefuente", rateBps: 250, accountCode: "236505", base: "subtotal", name: "Compras",
  } });
  const { id: purchaseOrderId } = await db.purchaseOrder.create({ data: {
    restaurantId, supplierId, number: 1, retefuenteCents: 75000000,
  } });
  await db.purchaseOrderRetention.create({ data: {
    restaurantId, purchaseOrderId, conceptId, name: "Compras", rateBps: 250, ratePpm: 25000, kind: "retefuente",
    accountCode: "236505", base: "subtotal", baseCents: 3000000000, amountCents: 75000000,
  } });
  return { restaurantId, purchaseOrderId, conceptId };
}

beforeEach(async () => { ({ restaurantId, purchaseOrderId, conceptId } = await fixture()); });
afterAll(async () => {
  await db.purchaseOrder.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});
const rows = (owner = restaurantId) => db.purchaseOrderRetention.findMany({
  where: { restaurantId: owner }, orderBy: { id: "asc" },
});
const backup = () => createBackup({ restaurantId, kind: "manual" });

it("restaura v2 comprimido con BIGINT y conserva la identidad de las líneas", async () => {
  const foreign = await fixture();
  const untouched = await rows(foreign.restaurantId);
  const [first] = await rows();
  await db.purchaseOrder.update({ where: { id: purchaseOrderId }, data: { retefuenteCents: 75000000 + 40 * 25000 } });
  await db.purchaseOrderRetention.createMany({ data: Array.from({ length: 40 }, () => ({
    ...first!, id: randomUUID(), conceptId: null, baseCents: 1000000, amountCents: 25000,
  })) });
  const expected = await rows();
  const saved = await backup();
  const data = (await db.restaurantBackup.findUniqueOrThrow({ where: { id: saved.id } })).data;
  expect(data).toMatchObject({ version: 2, compressed: expect.arrayContaining(["PurchaseOrderRetention"]) });
  await db.purchaseOrder.delete({ where: { id: purchaseOrderId } });
  expect(await rows()).toHaveLength(0);
  const restored = await restoreSnapshot({ restaurantId, backupId: saved.id });
  expect(restored.restored.PurchaseOrderRetention).toBe(41);
  expect(await rows()).toEqual(expected);
  expect(await rows(foreign.restaurantId)).toEqual(untouched);
});

it.each([1, 2])("restaura una copia v%i anterior a la tabla sin inventar detalles", async version => {
  if (version === 2) await db.ingredient.createMany({ data: Array.from({ length: 40 }, (_, i) => ({
    restaurantId, name: "Insumo " + i, measureKind: "mass" as const,
  })) });
  const saved = await backup();
  await db.$executeRaw`UPDATE "RestaurantBackup" SET data = data #- '{tables,PurchaseOrderRetention}',
    "tableCounts" = "tableCounts" - 'PurchaseOrderRetention' WHERE id = ${saved.id}`;
  const old = await db.restaurantBackup.findUniqueOrThrow({ where: { id: saved.id } });
  expect(old.data).toMatchObject({ version });
  await restoreSnapshot({ restaurantId, backupId: saved.id });
  expect(await rows()).toEqual([]);
  expect(await db.purchaseOrder.findUnique({ where: { id: purchaseOrderId } })).toMatchObject({ retefuenteCents: 75000000 });
});

it("las dos columnas BIGINT sobreviven sin truncar al respaldo aunque la cabecera INT4 no pueda representar el detalle", async () => {
  // Sonda de almacenamiento exclusivamente. El ingreso real de la compra
  // conserva su tope y el detalle inconsistente se descarta en Impuestos.
  const data = { baseCents: BigInt(90000000000), amountCents: BigInt(2250000000) };
  await db.purchaseOrderRetention.updateMany({ where: { purchaseOrderId }, data });
  const saved = await backup();
  await db.purchaseOrderRetention.deleteMany({ where: { purchaseOrderId } });
  await restoreSnapshot({ restaurantId, backupId: saved.id });
  expect(await rows()).toMatchObject([data]);
});

it("no exporta vínculos cruzados y reset-data elimina únicamente los del comercio", async () => {
  const foreign = await fixture();
  const [original] = await rows();
  await db.purchaseOrderRetention.createMany({ data: [
    { ...original!, id: randomUUID(), purchaseOrderId: foreign.purchaseOrderId },
    { ...original!, id: randomUUID(), conceptId: foreign.conceptId },
  ] });
  expect((await backup()).tableCounts.PurchaseOrderRetention).toBe(1);
  await db.purchaseOrderRetention.deleteMany({ where: { restaurantId, NOT: { id: original!.id } } });
  await db.retentionConcept.delete({ where: { id: conceptId } });
  expect((await backup()).tableCounts.PurchaseOrderRetention).toBe(1);
  const { slug } = await db.restaurant.findUniqueOrThrow({ where: { id: restaurantId } });
  const res = await reset(new Request("http://localhost", { method: "POST", body: JSON.stringify({ confirmSlug: slug, erp: true }) }),
    { params: Promise.resolve({ id: restaurantId }) });
  expect(res.status).toBe(200);
  expect(await rows()).toHaveLength(0);
  expect(await rows(foreign.restaurantId)).toHaveLength(1);
});
