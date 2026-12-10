// Acciones masivas de Insumos que este cambio agrega: aplicar un impuesto de
// compra a varios, y archivar/recuperar varios. Lo que se prueba acá es lo
// que NO se puede comprobar en la pantalla: permisos, aislamiento entre
// comercios, ids ajenos o inexistentes, el tope de la petición y la auditoría.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { POST as bulkIngredients } from "../src/app/api/operator/ingredients/bulk/route";

const scope = vi.hoisted(() => ({ restaurantId: "", denied: false }));
vi.mock("../src/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("../src/lib/erp/access", () => ({
  getErpContext: async () => (scope.denied
    ? { error: "module_disabled", status: 403 }
    : { restaurantId: scope.restaurantId, userId: null }),
  isDenied: (ctx: unknown) => typeof ctx === "object" && ctx !== null && "error" in ctx,
}));
vi.mock("../src/auth", () => ({ auth: async () => ({ user: { id: "bulk-tax-actor", email: "bulk-tax@example.invalid", role: "operator" } }) }));

const database = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/invalid");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !/^\/mesapay_.*(?:test|validation)$/.test(database.pathname)) {
  throw new Error("Isolated local database required");
}

const tenants: string[] = [];
const bulk = (payload: unknown) => bulkIngredients(new Request("http://localhost/api/operator/ingredients/bulk", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
}));
const makeTenant = async () => {
  const restaurant = await db.restaurant.create({ data: {
    name: "Bulk tax validation", slug: `bulk-tax-${randomUUID()}`,
    enabledModules: ["inventory", "purchasing", "recipes"],
  } });
  tenants.push(restaurant.id);
  return restaurant.id;
};
const makeIngredient = async (restaurantId: string, data: Record<string, unknown> = {}) =>
  db.ingredient.create({ data: { restaurantId, name: `Insumo ${randomUUID()}`, measureKind: "mass", ...data } });
const read = (id: string) => db.ingredient.findUniqueOrThrow({
  where: { id },
  select: { purchaseTaxIvaPct: true, purchaseTaxInc: true, active: true },
});

beforeEach(async () => {
  scope.denied = false;
  scope.restaurantId = await makeTenant();
});

afterAll(async () => {
  await db.auditEvent.deleteMany({ where: { restaurantId: { in: tenants } } });
  await db.restaurant.deleteMany({ where: { id: { in: tenants } } });
  await db.$disconnect();
});

describe("acción masiva «aplicar impuesto»", () => {
  it("aplica IVA + consumo a los seleccionados y deja constancia", async () => {
    const a = await makeIngredient(scope.restaurantId);
    const b = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 5 });
    const response = await bulk({ action: "tax", ids: [a.id, b.id], purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ updated: 2, skipped: 0 });
    expect(await read(a.id)).toMatchObject({ purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    expect(await read(b.id)).toMatchObject({ purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    const audit = await db.auditEvent.findMany({ where: { restaurantId: scope.restaurantId, kind: "ingredient.purchase_tax.update" } });
    expect(audit).toHaveLength(2);
    expect(audit[0].diff).toMatchObject({ after: { purchaseTaxIvaPct: 19, purchaseTaxInc: true } });
  });

  it("«quitar» deja las dos columnas en «sin definir», sin violar el CHECK", async () => {
    const a = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 19, purchaseTaxInc: true });
    expect((await bulk({ action: "tax", ids: [a.id], purchaseTaxIvaPct: null })).status).toBe(200);
    expect(await read(a.id)).toMatchObject({ purchaseTaxIvaPct: null, purchaseTaxInc: false });
  });

  it("«sin impuesto» (0) se guarda y NO es lo mismo que quitarlo", async () => {
    const a = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 19 });
    expect((await bulk({ action: "tax", ids: [a.id], purchaseTaxIvaPct: 0, purchaseTaxInc: false })).status).toBe(200);
    expect(await read(a.id)).toMatchObject({ purchaseTaxIvaPct: 0, purchaseTaxInc: false });
  });

  it("solo cuenta como cambiado lo que de verdad cambió", async () => {
    const same = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 19, purchaseTaxInc: false });
    const other = await makeIngredient(scope.restaurantId);
    const j = await (await bulk({ action: "tax", ids: [same.id, other.id], purchaseTaxIvaPct: 19 })).json();
    expect(j.updated).toBe(1);
    expect(j.changedIds).toEqual([same.id, other.id].filter((id) => id === other.id));
  });

  it("NUNCA toca insumos de otro comercio, aunque manden sus ids", async () => {
    const otherTenant = await makeTenant();
    const foreign = await makeIngredient(otherTenant, { purchaseTaxIvaPct: 5 });
    const mine = await makeIngredient(scope.restaurantId);
    const j = await (await bulk({ action: "tax", ids: [mine.id, foreign.id], purchaseTaxIvaPct: 19 })).json();
    expect(j.changedIds).toEqual([mine.id]);
    expect(await read(foreign.id)).toMatchObject({ purchaseTaxIvaPct: 5 });
  });

  it("ids inexistentes: no revienta; sin ninguno propio responde 404", async () => {
    const mine = await makeIngredient(scope.restaurantId);
    const mixed = await (await bulk({ action: "tax", ids: [mine.id, "no-existe"], purchaseTaxIvaPct: 19 })).json();
    expect(mixed.changedIds).toEqual([mine.id]);
    expect((await bulk({ action: "tax", ids: ["no-existe"], purchaseTaxIvaPct: 19 })).status).toBe(404);
  });

  it("rechaza un cuerpo inválido: tarifa fuera de rango, sin ids o más del tope", async () => {
    const mine = await makeIngredient(scope.restaurantId);
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 101 })).status).toBe(400);
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 19.5 })).status).toBe(400);
    expect((await bulk({ action: "tax", ids: [], purchaseTaxIvaPct: 19 })).status).toBe(400);
    expect((await bulk({ action: "tax", ids: Array.from({ length: 1001 }, () => mine.id), purchaseTaxIvaPct: 19 })).status).toBe(400);
    // Pedir solo el consumo sin decir la tarifa dejaría la fila contradictoria.
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxInc: true })).status).toBe(400);
  });

  it("sin los módulos del comercio no hace nada", async () => {
    const mine = await makeIngredient(scope.restaurantId, { purchaseTaxIvaPct: 5 });
    scope.denied = true;
    expect((await bulk({ action: "tax", ids: [mine.id], purchaseTaxIvaPct: 19 })).status).toBe(403);
    expect(await read(mine.id)).toMatchObject({ purchaseTaxIvaPct: 5 });
  });
});

describe("acción masiva «archivar / recuperar»", () => {
  it("archiva varios y recupera varios", async () => {
    const a = await makeIngredient(scope.restaurantId);
    const b = await makeIngredient(scope.restaurantId);
    expect(await (await bulk({ action: "active", ids: [a.id, b.id], active: false })).json()).toMatchObject({ updated: 2 });
    expect((await read(a.id)).active).toBe(false);
    expect((await read(b.id)).active).toBe(false);
    expect(await (await bulk({ action: "active", ids: [a.id, b.id], active: true })).json()).toMatchObject({ updated: 2 });
    expect((await read(a.id)).active).toBe(true);
  });

  it("los que ya estaban así no se cuentan como cambiados", async () => {
    const already = await makeIngredient(scope.restaurantId, { active: false });
    const j = await (await bulk({ action: "active", ids: [already.id], active: false })).json();
    expect(j.updated).toBe(0);
    expect(j.changedIds).toEqual([]);
  });

  it("no archiva insumos de otro comercio", async () => {
    const otherTenant = await makeTenant();
    const foreign = await makeIngredient(otherTenant);
    const mine = await makeIngredient(scope.restaurantId);
    await bulk({ action: "active", ids: [mine.id, foreign.id], active: false });
    expect((await read(foreign.id)).active).toBe(true);
    expect((await read(mine.id)).active).toBe(false);
  });
});
